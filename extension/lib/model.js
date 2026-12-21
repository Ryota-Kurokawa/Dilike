// Chrome API に依存しない純粋なデータ操作。Service Worker とパネルの両方から使う。

export const MAX_FAVORITES = 12;
export const MAX_FOLDER_DEPTH = 3; // フォルダを入れ子にできる階層の数
export const MAX_ARCHIVE = 300;
export const MAX_POOL = 300;
export const POOL_DAYS = 7; // 閉じたウィンドウのタブを、復元に備えて控えておく日数
export const COLORS = ['violet', 'blue', 'teal', 'green', 'amber', 'orange', 'rose', 'slate'];

export const ARCHIVE_MINUTES = [720, 1440, 10080, 43200, 0]; // 0 は自動アーカイブなし
export const TEXT_SIZE = { min: 11, max: 24, default: 13 };

export const clampTextSize = (value) =>
  Number.isFinite(value) ? Math.min(TEXT_SIZE.max, Math.max(TEXT_SIZE.min, Math.round(value))) : TEXT_SIZE.default;

export const uid = () => crypto.randomUUID();

export function createSpace({ name = '新しいスペース', icon = '✨', color = 'blue' } = {}) {
  return { id: uid(), name, icon, color, items: [] };
}

export function defaultState() {
  return {
    version: 1,
    favorites: [],
    spaces: [createSpace({ name: 'ホーム', icon: '🏠', color: 'violet' })],
    archive: [],
    settings: { archiveAfterMinutes: 720, newestFirst: true, textSize: TEXT_SIZE.default },
  };
}

export function defaultRuntime() {
  return {
    tabs: {}, // tabId -> { spaceId, itemId, url, title, name, seen, fresh }
    activeSpace: {}, // windowId -> spaceId
    activeTab: {}, // windowId -> tabId
    lastTab: {}, // `${windowId}:${spaceId}` -> tabId
    closed: {}, // windowId -> 閉じられた表示中タブの情報。次に表示するタブを選び直すために使う
    pool: [], // 再起動やウィンドウ復元時に、URL から所属を復元するための控え
    poolUntil: 0,
  };
}

export const isWebUrl = (url) => /^(https?|file):/i.test(url ?? '');
export const isNewTab = (url) => !url || /^chrome:\/\/(newtab|new-tab-page)/.test(url);
/** 後から同じ URL で開き直せるか。固定、アーカイブ、バックアップはこの判定をそろえて使う */
export const canOpen = (url) => typeof url === 'string' && /^(https?|file|chrome|chrome-extension|about):/i.test(url);
const isBlank = (url) => isNewTab(url) || url === 'about:blank';

const withoutHash = (url) => (url ?? '').split('#')[0];
/** 固定タブが登録時の URL から移動しているか */
export const hasDrifted = (item, url) => Boolean(url) && withoutHash(item.url) !== withoutHash(url);

/**
 * お気に入り・固定・フォルダを横断してアイテムを探す。
 * folder は直接の親フォルダ、path は外側から順に並べた祖先のフォルダ
 */
export function locate(state, id) {
  const inList = (list, extra) => {
    const index = list.findIndex((x) => x.id === id);
    return index < 0 ? null : { item: list[index], list, index, ...extra };
  };
  const search = (list, space, path) => {
    const here = inList(list, { section: 'pinned', space, folder: path.at(-1) ?? null, path });
    if (here) return here;
    for (const x of list) {
      if (x.type !== 'folder') continue;
      const found = search(x.children, space, [...path, x]);
      if (found) return found;
    }
    return null;
  };
  const fav = inList(state.favorites, { section: 'favorites', space: null, folder: null, path: [] });
  if (fav) return fav;
  for (const space of state.spaces) {
    const found = search(space.items, space, []);
    if (found) return found;
  }
  return null;
}

/** フォルダの中身も含めた、すべてのリンク */
export const links = (items) => items.flatMap((x) => (x.type === 'folder' ? links(x.children) : [x]));

/** その項目が占める階層の数。リンクは 0、空のフォルダは 1 */
export const height = (item) =>
  item?.type === 'folder' ? 1 + Math.max(0, ...item.children.map(height)) : 0;

/** フォルダの階層。外側のフォルダが 1、フォルダの外は 0 */
export function folderLevel(state, folderId) {
  if (!folderId) return 0;
  const found = locate(state, folderId);
  return found?.item.type === 'folder' ? found.path.length + 1 : 0;
}

/**
 * item を folderId のフォルダへ入れられるか。入れられなければ理由を返す。
 * item にはタブグループ(フォルダになる)を表す { type: 'folder', children: [] } も渡せる
 */
export function nestError(state, item, folderId) {
  if (!folderId || item?.type !== 'folder') return null;
  const found = locate(state, folderId);
  if (item.id && (folderId === item.id || found?.path.some((f) => f.id === item.id))) {
    return 'フォルダを自分の中には移動できません';
  }
  if (folderLevel(state, folderId) + height(item) > MAX_FOLDER_DEPTH) {
    return `フォルダは ${MAX_FOLDER_DEPTH} 階層までです`;
  }
  return null;
}

export const getSpace = (state, id) => state.spaces.find((s) => s.id === id) ?? null;

export const activeSpaceId = (state, rt, windowId) =>
  (getSpace(state, rt.activeSpace[windowId]) ?? state.spaces[0]).id;

/** タブが属するスペース。お気に入りは全スペース共通なので null */
export function spaceOfTab(state, entry) {
  if (!entry) return null;
  if (entry.itemId) {
    const found = locate(state, entry.itemId);
    if (found) return found.space?.id ?? null;
  }
  return (getSpace(state, entry.spaceId) ?? state.spaces[0]).id;
}

/** target: { section, spaceId?, folderId?, refId?, after? } */
export function insertItem(state, item, target) {
  let list;
  if (target.section === 'favorites') {
    if (item.type === 'folder') throw new Error('フォルダはお気に入りに追加できません');
    if (state.favorites.length >= MAX_FAVORITES) {
      throw new Error(`お気に入りは最大 ${MAX_FAVORITES} 件です`);
    }
    list = state.favorites;
  } else {
    const space = getSpace(state, target.spaceId);
    if (!space) throw new Error('スペースが見つかりません');
    list = space.items;
    if (target.folderId) {
      const found = locate(state, target.folderId);
      if (found?.item.type !== 'folder' || found.space !== space) throw new Error('フォルダが見つかりません');
      const error = nestError(state, item, target.folderId);
      if (error) throw new Error(error);
      list = found.item.children;
    }
  }
  const ref = target.refId ? list.findIndex((x) => x.id === target.refId) : -1;
  list.splice(ref < 0 ? list.length : ref + (target.after ? 1 : 0), 0, item);
}

export function removeItem(state, id) {
  const found = locate(state, id);
  if (!found) return null;
  found.list.splice(found.index, 1);
  return found.item;
}

export function moveItem(state, id, target) {
  if (target.refId === id) return;
  const found = locate(state, id);
  if (!found) throw new Error('項目が見つかりません');
  const error = target.section === 'pinned' && nestError(state, found.item, target.folderId);
  if (error) throw new Error(error);
  found.list.splice(found.index, 1);
  try {
    insertItem(state, found.item, target);
  } catch (e) {
    found.list.splice(found.index, 0, found.item);
    throw e;
  }
}

/** フォルダを消し、中身は元の位置に残す */
export function dissolveFolder(state, id) {
  const found = locate(state, id);
  if (found?.item.type !== 'folder') return;
  found.list.splice(found.index, 1, ...found.item.children);
}

/** tabs.move に渡す index。move は「取り除いた後」の位置で解釈される */
export function moveIndex(from, target, after) {
  const index = target + (after ? 1 : 0);
  return from < index ? index - 1 : index;
}

/** batch は、まとめて片付けたタブを一度に戻すための目印 */
export function addToArchive(state, { url, title, spaceId, batch }, now = Date.now()) {
  if (isBlank(url) || !canOpen(url)) return;
  state.archive.unshift({ id: uid(), url, title: title || url, spaceId, archivedAt: now, ...(batch && { batch }) });
  state.archive.length = Math.min(state.archive.length, MAX_ARCHIVE);
}

/** 「今日」の片付け対象か。固定・グループ・表示中・音声再生中のタブと、閉じると開き直せないタブは残す */
export function isClearable(tab, entry, visibleSplits = new Set()) {
  if (!entry || entry.itemId) return false;
  if (tab.active || tab.pinned || tab.audible) return false;
  if ((tab.groupId ?? -1) !== -1) return false;
  const url = tab.url || tab.pendingUrl;
  if (!isBlank(url) && !canOpen(url)) return false;
  if ((tab.splitViewId ?? -1) !== -1 && visibleSplits.has(tab.splitViewId)) return false;
  return true;
}

export function isStale(entry, settings, now = Date.now()) {
  return settings.archiveAfterMinutes > 0 && now - entry.seen >= settings.archiveAfterMinutes * 60_000;
}

/** 控えから URL が一致するものを 1 件取り出す */
export function takeFromPool(state, pool, url) {
  if (!isWebUrl(url)) return null;
  const i = pool.findIndex((p) => p.url === url);
  if (i < 0) return null;
  const [{ closedAt, ...found }] = pool.splice(i, 1);
  if (found.itemId && !locate(state, found.itemId)) delete found.itemId;
  return found;
}

/** 期限を過ぎた控えを除く。閲覧した URL をいつまでも残さないため */
export const freshPool = (pool, now = Date.now()) => pool.filter((p) => now - p.closedAt < POOL_DAYS * 86_400_000);

export function snapshotOf(rt) {
  const open = Object.values(rt.tabs).filter((t) => isWebUrl(t.url));
  return [...open, ...rt.pool]
    .slice(0, MAX_POOL)
    .map(({ fresh, batch, ...rest }) => rest);
}

/** 入力が URL らしければ正規化した URL、検索語なら null */
export function parseUrlInput(text) {
  const t = text.trim();
  if (!t || /\s/.test(t)) return null;
  if (/^(https?|file|chrome|chrome-extension|about):/i.test(t)) return t;
  if (/^(localhost|\d{1,3}(\.\d{1,3}){3})(:\d+)?([/?#].*)?$/i.test(t)) return `http://${t}`;
  if (/^([\p{L}\p{N}-]+\.)+\p{L}{2,}(:\d+)?([/?#].*)?$/iu.test(t)) return `https://${t}`;
  return null;
}
