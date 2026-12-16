// Arc の StorableSidebar.json を Dilike の形に変換する。
import { uid, isWebUrl, MAX_FAVORITES, MAX_ARCHIVE } from './model.js';

const ICONS = { planet: '🪐', star: '⭐', heart: '❤️', home: '🏠', briefcase: '💼', book: '📖', bulb: '💡' };

// 配列は「ID, 本体, ID, 本体…」の並び。版によっては辞書や本体だけの配列もある。
const entities = (source) =>
  (Array.isArray(source) ? source : Object.values(source ?? {}))
    .map((x) => x?.value ?? x)
    .filter((x) => x && typeof x === 'object' && x.id);

/** ["pinned", id, ...] と [{ pinned: {} }, id, ...] の両方を { pinned: id } にする */
function containerIds(space) {
  const list = space.containerIDs ?? space.newContainerIDs ?? [];
  const out = {};
  for (let i = 0; i + 1 < list.length; i += 2) {
    out[typeof list[i] === 'string' ? list[i] : Object.keys(list[i])[0]] = list[i + 1];
  }
  return out;
}

/** テーマの代表色を、色相が近い Dilike の色へ割り当てる */
export function nearestColor(rgb) {
  if (!rgb) return 'blue';
  const [r, g, b] = [rgb.red, rgb.green, rgb.blue].map((v) => Math.min(1, Math.max(0, v ?? 0)));
  const max = Math.max(r, g, b);
  const d = max - Math.min(r, g, b);
  if (d < 0.1 || d / max < 0.15) return 'slate';
  const hue = 60 * (max === r ? ((g - b) / d + 6) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4);
  const hues = { orange: 22, amber: 42, green: 143, teal: 180, blue: 216, violet: 253, rose: 338 };
  const distance = (h) => Math.min(Math.abs(h - hue), 360 - Math.abs(h - hue));
  return Object.keys(hues).reduce((best, name) => (distance(hues[name]) < distance(hues[best]) ? name : best));
}

export function parseArc(json) {
  const containers = (json?.sidebar?.containers ?? []).filter((c) => c.spaces);
  if (!containers.length) throw new Error('Arc のサイドバーデータではないようです');

  const items = new Map(containers.flatMap((c) => entities(c.items)).map((x) => [x.id, x]));
  let skipped = 0;

  const toLink = ({ title: custom, data: { tab } }) => {
    if (!isWebUrl(tab.savedURL)) {
      skipped++; // arc:// などの内部ページ
      return null;
    }
    const link = { type: 'link', id: uid(), url: tab.savedURL, title: tab.savedTitle || custom || tab.savedURL };
    if (custom && custom !== link.title) link.name = custom;
    return link;
  };

  /** 子を順に変換する。フォルダの入れ子は 1 階層にならし、名前に親の名前を残す */
  function convert(parentId, path = [], seen = new Set()) {
    const links = [];
    const folders = []; // 入れ子のフォルダ。親の直後に並べる
    const out = [];
    for (const id of items.get(parentId)?.childrenIds ?? []) {
      const item = items.get(id);
      if (!item || seen.has(id)) continue;
      seen.add(id);
      if (item.data?.tab) {
        const link = toLink(item);
        if (link) (path.length ? links : out).push(link);
      } else if (item.data?.list) {
        const name = item.title || '名前のないフォルダ';
        const inner = convert(id, [...path, name], seen);
        const folder = { type: 'folder', id: uid(), name: [...path, name].join(' / '), collapsed: true, children: inner.links };
        // 中身が入れ子のフォルダだけなら、空の親は作らない
        const group = inner.links.length || !inner.folders.length ? [folder, ...inner.folders] : inner.folders;
        (path.length ? folders : out).push(...group);
      } else {
        // 分割表示などの入れ物は、中のタブだけをその場に取り出す
        const inner = convert(id, path, seen);
        (path.length ? links : out).push(...(path.length ? inner.links : inner.out));
        folders.push(...inner.folders);
      }
    }
    return { out, links, folders };
  }

  const spaces = containers.flatMap((c) => entities(c.spaces)).map((space) => {
    const ids = containerIds(space);
    const info = space.customInfo ?? {};
    return {
      arcId: space.id,
      name: space.title || '名前のないスペース',
      icon: info.iconType?.emoji_v2 || ICONS[info.iconType?.icon] || '🗂️',
      color: nearestColor(info.windowTheme?.primaryColorPalette?.midTone),
      items: convert(ids.pinned).out,
      today: convert(ids.unpinned).out.flatMap((x) => (x.type === 'folder' ? x.children : [x])),
    };
  });
  const favorites = containers
    .flatMap((c) => c.topAppsContainerIDs ?? [])
    .filter((id) => typeof id === 'string')
    .flatMap((id) => convert(id).out)
    .filter((x) => x.type === 'link');

  return { favorites, spaces, skipped };
}

export const countLinks = (items) => items.reduce((n, x) => n + (x.type === 'folder' ? x.children.length : 1), 0);

/** 取り込み済みのスペースと、登録済みのお気に入りを除いた差分 */
export function planImport(state, parsed) {
  const known = new Set(state.spaces.map((s) => s.arcId).filter(Boolean));
  const spaces = parsed.spaces.filter((s) => !known.has(s.arcId));
  // 上限を超えて固定タブに回したお気に入りも、2 回目の取り込みで重複させない
  const urls = new Set([
    ...state.favorites,
    ...state.spaces.flatMap((s) => s.items).flatMap((x) => (x.type === 'folder' ? x.children : [x])),
  ].map((x) => x.url));
  const fresh = parsed.favorites.filter((f) => !urls.has(f.url) && urls.add(f.url));
  const room = Math.max(0, MAX_FAVORITES - state.favorites.length);
  return {
    spaces,
    alreadyImported: parsed.spaces.length - spaces.length,
    favorites: fresh.slice(0, room),
    overflow: fresh.slice(room),
    today: spaces.reduce((n, s) => n + s.today.length, 0),
    skipped: parsed.skipped,
  };
}

/** 既存のデータは変えず、追加だけを行う。最初に追加したスペースの ID を返す */
export function applyImport(state, parsed, now = Date.now()) {
  const plan = planImport(state, parsed);
  state.favorites.push(...plan.favorites);
  const added = plan.spaces.map(({ today, ...space }) => {
    const id = uid();
    for (const t of today) {
      if (state.archive.length >= MAX_ARCHIVE) break;
      state.archive.push({ id: uid(), url: t.url, title: t.name || t.title, spaceId: id, archivedAt: now });
    }
    return { id, ...space };
  });
  state.spaces.push(...added);
  if (plan.overflow.length) (added[0] ?? state.spaces[0]).items.unshift(...plan.overflow);
  return added[0]?.id ?? null;
}
