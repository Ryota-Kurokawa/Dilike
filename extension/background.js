import * as M from './lib/model.js';
import { applyImport } from './lib/arc.js';
import { readBackup } from './lib/backup.js';

const ALARM = 'auto-archive';
const NO_GROUP = -1;
const inSplit = (tab) => (tab.splitViewId ?? -1) !== -1;

// ---- 状態の読み書き -------------------------------------------------------
// 変更はすべてこのキューを通し、イベントが同時に来ても上書きし合わないようにする。

let queue = Promise.resolve();

function mutate(fn) {
  const run = queue.then(async () => {
    const ctx = await load();
    const result = await fn(ctx);
    await save(ctx);
    return result;
  });
  queue = run.catch(() => {});
  return run;
}

// タイトルは点滅するページもある。それだけの変化では、控え全体をディスクへ書き直さない
const withoutTitles = (snapshot) => JSON.stringify(snapshot, (key, value) => (key === 'title' ? undefined : value));

async function load() {
  const [{ state, snapshot }, { runtime }] = await Promise.all([
    chrome.storage.local.get(['state', 'snapshot']),
    chrome.storage.session.get('runtime'),
  ]);
  const ctx = {
    state: state ?? M.defaultState(),
    rt: runtime ?? M.defaultRuntime(),
    before: { state: JSON.stringify(state), runtime: JSON.stringify(runtime), snapshot: withoutTitles(snapshot) },
  };
  if (!runtime) {
    // ブラウザの再起動直後、または拡張機能の読み込み直後
    ctx.rt.pool = (snapshot ?? []).map((entry) => ({ closedAt: Date.now(), ...entry }));
    ctx.rt.poolUntil = Date.now() + 120_000;
    for (const tab of await chrome.tabs.query({})) {
      await adopt(ctx, tab);
      if (tab.active) onActive(ctx, tab.windowId, tab.id);
    }
  }
  return ctx;
}

async function save({ state, rt, before }) {
  const snapshot = M.snapshotOf(rt);
  const local = {};
  if (JSON.stringify(state) !== before.state) local.state = state;
  if (withoutTitles(snapshot) !== before.snapshot) local.snapshot = snapshot;
  if (Object.keys(local).length) await chrome.storage.local.set(local);
  if (JSON.stringify(rt) !== before.runtime) await chrome.storage.session.set({ runtime: rt });
}

// ---- タブと所属の対応付け -------------------------------------------------

async function adopt(ctx, tab) {
  const { state, rt } = ctx;
  if (rt.tabs[tab.id]) return;
  const url = tab.pendingUrl || tab.url || '';
  const match = Date.now() < rt.poolUntil ? M.takeFromPool(state, rt.pool, url) : null;
  rt.tabs[tab.id] = {
    spaceId: M.activeSpaceId(state, rt, tab.windowId),
    seen: Date.now(),
    fresh: !match,
    ...match,
    url,
    title: tab.title || match?.title || '',
  };
  await separate(ctx, tab.id, tab.windowId);
}

function onActive({ state, rt }, windowId, tabId) {
  const now = Date.now();
  const previous = rt.tabs[rt.activeTab[windowId]];
  if (previous) previous.seen = now;
  rt.activeTab[windowId] = tabId;
  const entry = rt.tabs[tabId];
  if (!entry) return;
  entry.seen = now;
  const spaceId = M.spaceOfTab(state, entry);
  if (!spaceId) return;
  rt.activeSpace[windowId] = spaceId;
  rt.lastTab[`${windowId}:${spaceId}`] = tabId;
}

const bind = ({ rt }, tab, entry) => {
  rt.tabs[tab.id] = { seen: Date.now(), url: tab.pendingUrl || tab.url || '', title: tab.title ?? '', ...entry };
};

async function boundTab({ rt }, itemId, windowId) {
  const tabs = await chrome.tabs.query({ windowId });
  return tabs.find((t) => rt.tabs[t.id]?.itemId === itemId) ?? null;
}

/** 同じスペース内で最後に使ったタブ */
async function recentInSpace({ state, rt }, windowId, spaceId, excludeId) {
  const tabs = (await chrome.tabs.query({ windowId })).filter(
    (t) => t.id !== excludeId && M.spaceOfTab(state, rt.tabs[t.id] ?? {}) === spaceId && rt.tabs[t.id],
  );
  const last = tabs.find((t) => t.id === rt.lastTab[`${windowId}:${spaceId}`]);
  return last ?? tabs.sort((a, b) => rt.tabs[b.id].seen - rt.tabs[a.id].seen)[0] ?? null;
}

async function switchSpace(ctx, windowId, spaceId) {
  if (!M.getSpace(ctx.state, spaceId)) throw new Error('スペースが見つかりません');
  ctx.rt.activeSpace[windowId] = spaceId;
  const tab = await recentInSpace(ctx, windowId, spaceId);
  if (tab) await chrome.tabs.update(tab.id, { active: true });
}

async function stepSpace(ctx, windowId, step) {
  const { spaces } = ctx.state;
  if (spaces.length < 2) return;
  const i = spaces.findIndex((s) => s.id === M.activeSpaceId(ctx.state, ctx.rt, windowId));
  await switchSpace(ctx, windowId, spaces[(i + step + spaces.length) % spaces.length].id);
}

/** 固定との対応を外して「今日」のタブにする。付けた名前は引き継ぐ */
function unbind(entry, item, spaceId) {
  delete entry.itemId;
  entry.spaceId = spaceId;
  if (item?.name) entry.name = item.name;
}

/** 同じ固定タブが 1 つのウィンドウに 2 枚そろったら、後から来たほうを「今日」に移す。一覧には 1 枚しか出せないため */
async function separate(ctx, tabId, windowId) {
  const { state, rt } = ctx;
  const entry = rt.tabs[tabId];
  if (!entry?.itemId) return;
  const twin = (await chrome.tabs.query({ windowId })).some((t) => t.id !== tabId && rt.tabs[t.id]?.itemId === entry.itemId);
  if (!twin) return;
  unbind(entry, M.locate(state, entry.itemId)?.item, M.spaceOfTab(state, entry) ?? M.activeSpaceId(state, rt, windowId));
}

async function clearableTabs({ rt }, query) {
  const tabs = await chrome.tabs.query(query);
  const visible = new Set(tabs.filter((t) => t.active && inSplit(t)).map((t) => t.splitViewId));
  return tabs.filter((t) => M.isClearable(t, rt.tabs[t.id], visible));
}

/** 片付けた件数と、元に戻すときの目印を返す */
async function clearToday(ctx, windowId) {
  const spaceId = M.activeSpaceId(ctx.state, ctx.rt, windowId);
  const ids = (await clearableTabs(ctx, { windowId }))
    .filter((t) => M.spaceOfTab(ctx.state, ctx.rt.tabs[t.id]) === spaceId)
    .map((t) => t.id);
  const batch = M.uid();
  for (const id of ids) ctx.rt.tabs[id].batch = batch;
  if (ids.length) await chrome.tabs.remove(ids); // アーカイブへの記録は onRemoved が行う
  return { count: ids.length, batch };
}

function pinTab(ctx, tab, target) {
  const entry = ctx.rt.tabs[tab.id];
  const url = tab.url || tab.pendingUrl;
  if (M.isNewTab(url)) throw new Error('新しいタブページは固定できません');
  if (!M.canOpen(url)) throw new Error('この種類のページは、後から開き直せないため固定できません');
  const item = { type: 'link', id: M.uid(), url, title: tab.title || url };
  if (entry?.name) item.name = entry.name;
  M.insertItem(ctx.state, item, target);
  bind(ctx, tab, { ...entry, name: undefined, itemId: item.id });
}

// ---- パネルから呼ばれる操作 ------------------------------------------------

const actions = {
  ping() {},

  async openItem(ctx, { itemId, windowId }) {
    const found = M.locate(ctx.state, itemId);
    if (!found) throw new Error('項目が見つかりません');
    const open = await boundTab(ctx, itemId, windowId);
    if (open) return void (await chrome.tabs.update(open.id, { active: true }));
    const tab = await chrome.tabs.create({ url: found.item.url, windowId });
    bind(ctx, tab, { itemId, spaceId: found.space?.id ?? null });
  },

  async closeTab(ctx, { tabId }) {
    const tab = await chrome.tabs.get(tabId);
    if (tab.active) {
      // Chrome に任せると別スペースの隣のタブへ飛ぶことがあるため、先に移動先を決める
      const spaceId = M.activeSpaceId(ctx.state, ctx.rt, tab.windowId);
      const next = await recentInSpace(ctx, tab.windowId, spaceId, tabId);
      const alone = (await chrome.tabs.query({ windowId: tab.windowId })).length === 1;
      if (next) await chrome.tabs.update(next.id, { active: true });
      else if (alone || !M.isNewTab(tab.url)) await chrome.tabs.create({ windowId: tab.windowId });
    }
    await chrome.tabs.remove(tabId);
  },

  async pinTab(ctx, { tabId, target }) {
    pinTab(ctx, await chrome.tabs.get(tabId), target);
  },

  /** タブグループを、同じ名前のフォルダとして固定する */
  async pinGroup(ctx, { groupId, target }) {
    const group = await chrome.tabGroups.get(groupId);
    const members = (await chrome.tabs.query({ windowId: group.windowId, groupId })).filter((tab) => {
      const entry = ctx.rt.tabs[tab.id];
      const url = tab.url || tab.pendingUrl;
      return entry && !entry.itemId && !M.isNewTab(url) && M.canOpen(url);
    });
    if (!members.length) throw new Error('固定できるタブがグループにありません');
    const folder = { type: 'folder', id: M.uid(), name: group.title || '名前のないフォルダ', collapsed: group.collapsed, children: [] };
    M.insertItem(ctx.state, folder, target);
    for (const tab of members) pinTab(ctx, tab, { section: 'pinned', spaceId: target.spaceId, folderId: folder.id });
    await chrome.tabs.ungroup(members.map((tab) => tab.id));
  },

  async moveGroupToSpace(ctx, { groupId, spaceId }) {
    if (!M.getSpace(ctx.state, spaceId)) return;
    for (const tab of await chrome.tabs.query({ groupId })) {
      const entry = ctx.rt.tabs[tab.id];
      if (entry && !entry.itemId) entry.spaceId = spaceId;
    }
  },

  moveItem(ctx, { itemId, target }) {
    M.moveItem(ctx.state, itemId, target);
  },

  async unpinItem(ctx, { itemId, windowId, open }) {
    const found = M.locate(ctx.state, itemId);
    if (!found) return;
    const spaceId = M.activeSpaceId(ctx.state, ctx.rt, windowId);
    if (open && !(await boundTab(ctx, itemId, windowId))) {
      bind(ctx, await chrome.tabs.create({ url: found.item.url, windowId }), { itemId, spaceId });
    }
    M.removeItem(ctx.state, itemId);
    for (const entry of Object.values(ctx.rt.tabs)) if (entry.itemId === itemId) unbind(entry, found.item, spaceId);
  },

  async resetItem(ctx, { itemId, windowId }) {
    const found = M.locate(ctx.state, itemId);
    const tab = await boundTab(ctx, itemId, windowId);
    if (found && tab) await chrome.tabs.update(tab.id, { url: found.item.url, active: true });
  },

  /** ショートカット用。固定タブやお気に入りから開いたタブを、登録した URL に戻す */
  async resetTab(ctx, { tabId }) {
    const itemId = ctx.rt.tabs[tabId]?.itemId;
    const item = itemId && M.locate(ctx.state, itemId)?.item;
    if (!item) return;
    const tab = await chrome.tabs.get(tabId);
    if (tab.url !== item.url) await chrome.tabs.update(tabId, { url: item.url });
  },

  async rebaseItem(ctx, { itemId, windowId }) {
    const found = M.locate(ctx.state, itemId);
    const tab = await boundTab(ctx, itemId, windowId);
    if (!found || !tab) return;
    if (!M.canOpen(tab.url)) throw new Error('この種類のページは、後から開き直せないため登録できません');
    Object.assign(found.item, { url: tab.url, title: tab.title });
  },

  renameItem(ctx, { itemId, name }) {
    const item = M.locate(ctx.state, itemId)?.item;
    if (!item) return;
    if (item.type === 'folder') item.name = name || item.name;
    else if (name) item.name = name;
    else delete item.name; // 空にすると元のタイトルへ戻る
  },

  renameTab(ctx, { tabId, name }) {
    const entry = ctx.rt.tabs[tabId];
    if (entry) entry.name = name || undefined;
  },

  createFolder(ctx, { spaceId, folderId }) {
    const folder = { type: 'folder', id: M.uid(), name: '新しいフォルダ', collapsed: false, children: [] };
    M.insertItem(ctx.state, folder, { section: 'pinned', spaceId, folderId });
    if (folderId) M.locate(ctx.state, folderId).item.collapsed = false; // 作ったフォルダが見えるように開く
    return folder.id;
  },

  toggleFolder(ctx, { itemId }) {
    const item = M.locate(ctx.state, itemId)?.item;
    if (item) item.collapsed = !item.collapsed;
  },

  dissolveFolder(ctx, { itemId }) {
    M.dissolveFolder(ctx.state, itemId);
  },

  async createSpace(ctx, { windowId, name, icon, color }) {
    const space = M.createSpace({ name, icon, color });
    const current = M.activeSpaceId(ctx.state, ctx.rt, windowId);
    ctx.state.spaces.splice(ctx.state.spaces.findIndex((s) => s.id === current) + 1, 0, space);
    ctx.rt.activeSpace[windowId] = space.id;
  },

  updateSpace(ctx, { spaceId, name, icon, color }) {
    const space = M.getSpace(ctx.state, spaceId);
    if (space) Object.assign(space, { name, icon, color });
  },

  deleteSpace(ctx, { spaceId }) {
    const { spaces } = ctx.state;
    if (spaces.length < 2) throw new Error('最後のスペースは削除できません');
    const i = spaces.findIndex((s) => s.id === spaceId);
    if (i < 0) return;
    const fallback = spaces[i === 0 ? 1 : i - 1].id;
    // 開いているタブは閉じず、隣のスペースの「今日」へ移す
    for (const entry of Object.values(ctx.rt.tabs)) {
      if (M.spaceOfTab(ctx.state, entry) !== spaceId) continue;
      unbind(entry, entry.itemId && M.locate(ctx.state, entry.itemId)?.item, fallback);
    }
    spaces.splice(i, 1);
    for (const [win, id] of Object.entries(ctx.rt.activeSpace)) {
      if (id === spaceId) ctx.rt.activeSpace[win] = fallback;
    }
  },

  switchSpace: (ctx, { windowId, spaceId }) => switchSpace(ctx, windowId, spaceId),
  stepSpace: (ctx, { windowId, step }) => stepSpace(ctx, windowId, step),

  moveTabToSpace(ctx, { tabId, spaceId }) {
    const entry = ctx.rt.tabs[tabId];
    if (!entry || !M.getSpace(ctx.state, spaceId)) return;
    entry.spaceId = spaceId;
  },

  /** after は画面上の並びでの前後 */
  async moveTab(ctx, { tabId, refTabId, after }) {
    if (tabId === refTabId) return;
    const ref = await chrome.tabs.get(refTabId);
    const tab = await chrome.tabs.get(tabId);
    if (inSplit(tab)) throw new Error('分割表示中のタブは並べ替えできません');
    const nativeAfter = after !== ctx.state.settings.newestFirst;
    if (tab.groupId !== ref.groupId) {
      if (ref.groupId === NO_GROUP) await chrome.tabs.ungroup(tabId);
      else await chrome.tabs.group({ tabIds: tabId, groupId: ref.groupId });
    }
    const all = await chrome.tabs.query({ windowId: ref.windowId });
    const edge = all
      .filter((t) => t.id === refTabId || (inSplit(ref) && t.splitViewId === ref.splitViewId))
      .map((t) => t.index);
    const target = nativeAfter ? Math.max(...edge) : Math.min(...edge);
    const from = all.find((t) => t.id === tabId)?.index ?? Infinity;
    await chrome.tabs.move(tabId, { windowId: ref.windowId, index: M.moveIndex(from, target, nativeAfter) });
  },

  clearToday: (ctx, { windowId }) => clearToday(ctx, windowId),

  async restoreArchived(ctx, { ids, windowId }) {
    const items = ctx.state.archive.filter((a) => ids.includes(a.id));
    for (const item of items.reverse()) {
      const tab = await chrome.tabs.create({ url: item.url, windowId, active: items.length === 1 });
      const spaceId = (M.getSpace(ctx.state, item.spaceId) ?? ctx.state.spaces[0]).id;
      bind(ctx, tab, { spaceId, title: item.title });
      if (items.length === 1) ctx.rt.activeSpace[windowId] = spaceId;
    }
    ctx.state.archive = ctx.state.archive.filter((a) => !ids.includes(a.id));
  },

  deleteArchived(ctx, { ids }) {
    ctx.state.archive = ids ? ctx.state.archive.filter((a) => !ids.includes(a.id)) : [];
    if (!ids) ctx.rt.pool = []; // すべて消去なら、閉じたウィンドウの控えにも URL を残さない
  },

  /** 今のデータを丸ごと置き換える。取り消しに使えるよう、置き換える前の状態を返す */
  restoreBackup(ctx, { backup, owners }) {
    const before = {
      state: structuredClone(ctx.state),
      owners: Object.fromEntries(Object.entries(ctx.rt.tabs).map(([id, { itemId, spaceId }]) => [id, { itemId, spaceId }])),
    };
    const next = owners ? backup.state : readBackup(backup); // 取り消しは、直前に返した状態をそのまま戻す
    for (const [id, entry] of Object.entries(ctx.rt.tabs)) {
      const { itemId, spaceId } = owners?.[id] ?? entry;
      entry.spaceId = M.getSpace(next, spaceId)?.id ?? next.spaces[0].id;
      // 対応する固定タブがなくなったタブは「今日」に移し、見えなくなるのを防ぐ
      if (itemId && M.locate(next, itemId)) entry.itemId = itemId;
      else unbind(entry, entry.itemId && M.locate(ctx.state, entry.itemId)?.item, entry.spaceId);
    }
    ctx.state = next;
    return before;
  },

  importArc(ctx, { parsed, windowId }) {
    const spaceId = applyImport(ctx.state, parsed);
    if (spaceId) ctx.rt.activeSpace[windowId] = spaceId;
  },

  setSettings(ctx, { settings }) {
    Object.assign(ctx.state.settings, settings);
  },

  /** 表示中のタブの右隣に並べて分割する (Chrome 155+) */
  async split(ctx, { tabId, itemId, windowId }) {
    if (!chrome.tabs.createSplit) throw new Error('分割表示には Chrome 155 以降が必要です');
    let [active] = await chrome.tabs.query({ active: true, windowId });
    if (inSplit(active)) throw new Error('表示中のタブはすでに分割されています');
    let other = itemId ? await boundTab(ctx, itemId, windowId) : await chrome.tabs.get(tabId);
    if (!other) {
      const found = M.locate(ctx.state, itemId);
      const tab = await chrome.tabs.create({ url: found.item.url, windowId, splitWithTabId: active.id });
      bind(ctx, tab, { itemId, spaceId: found.space?.id ?? null });
      return;
    }
    if (other.id === active.id) throw new Error('表示中のタブ同士は分割できません');
    if (inSplit(other)) throw new Error('そのタブはすでに分割されています');
    // createSplit は「隣り合い、同じウィンドウ・グループ・ピン留め状態」を要求する
    if (other.pinned !== active.pinned) await chrome.tabs.update(other.id, { pinned: active.pinned });
    if (other.groupId !== active.groupId) {
      if (active.groupId === NO_GROUP) await chrome.tabs.ungroup(other.id);
      else await chrome.tabs.group({ tabIds: other.id, groupId: active.groupId });
    }
    [active, other] = await Promise.all([chrome.tabs.get(active.id), chrome.tabs.get(other.id)]);
    const from = other.windowId === windowId ? other.index : Infinity;
    await chrome.tabs.move(other.id, { windowId, index: M.moveIndex(from, active.index, true) });
    await chrome.tabs.createSplit([active.id, other.id]);
  },
};

chrome.runtime.onMessage.addListener((msg, sender, reply) => {
  if (sender.id !== chrome.runtime.id || !Object.hasOwn(actions, msg?.type)) return;
  mutate((ctx) => actions[msg.type](ctx, msg)).then(
    (result) => reply({ ok: true, result }),
    (error) => reply({ ok: false, error: error.message }),
  );
  return true;
});

// ---- Chrome のイベント -----------------------------------------------------

const ignore = () => {}; // タブが先に閉じられた等。次のイベントで整合する

chrome.tabs.onCreated.addListener((tab) => {
  mutate((ctx) => adopt(ctx, tab)).catch(ignore);
});

chrome.tabs.onUpdated.addListener((tabId, change, tab) => {
  if (change.url === undefined && change.title === undefined) return;
  mutate(async (ctx) => {
    const { state, rt } = ctx;
    const entry = rt.tabs[tabId];
    if (!entry) return adopt(ctx, tab);
    if (change.url !== undefined) {
      entry.url = change.url;
      // 復元中のタブは URL が後から届くので、ここでもう一度照合する
      if (entry.fresh && M.isWebUrl(change.url)) {
        const match = Date.now() < rt.poolUntil ? M.takeFromPool(state, rt.pool, change.url) : null;
        Object.assign(entry, match);
        entry.fresh = false;
        if (match) await separate(ctx, tabId, tab.windowId);
        if (tab.active) onActive(ctx, tab.windowId, tabId);
      }
    }
    if (change.title !== undefined) entry.title = change.title;
  }).catch(ignore);
});

// 戻る先は、閉じたタブの所属ではなく、パネルで見ていたスペース
const closedInfo = ({ state, rt }, windowId, entry) => ({
  spaceId: M.activeSpaceId(state, rt, windowId),
  blank: M.isNewTab(entry.url),
});

/** 直前まで表示していたタブが閉じられたための切り替えなら、その情報を返す。onRemoved とどちらが先に届いてもよい */
async function takeClosed(ctx, windowId, tabId) {
  const { rt } = ctx;
  const known = rt.closed?.[windowId];
  if (known) {
    delete rt.closed[windowId];
    return known;
  }
  const previous = rt.activeTab[windowId];
  if (!previous || previous === tabId || !rt.tabs[previous]) return null;
  const exists = await chrome.tabs.get(previous).then(() => true, () => false);
  return exists ? null : closedInfo(ctx, windowId, rt.tabs[previous]);
}

chrome.tabs.onActivated.addListener(({ tabId, windowId }) => {
  mutate(async (ctx) => {
    const { state, rt } = ctx;
    const closed = await takeClosed(ctx, windowId, tabId);
    const spaceId = M.spaceOfTab(state, rt.tabs[tabId]);
    if (!closed || !spaceId || spaceId === closed.spaceId) return onActive(ctx, windowId, tabId);
    // ⌘W などで閉じると Chrome は隣のタブを選ぶ。それが別スペースなら、見ていたスペースのタブを選び直す
    rt.activeSpace[windowId] = closed.spaceId;
    let next = await recentInSpace(ctx, windowId, closed.spaceId);
    if (next) await chrome.tabs.update(next.id, { active: true });
    else if (!closed.blank) next = await chrome.tabs.create({ windowId });
    rt.activeTab[windowId] = next?.id ?? tabId;
  }).catch(ignore);
});

chrome.tabs.onRemoved.addListener((tabId, { isWindowClosing, windowId }) => {
  mutate((ctx) => {
    const { state, rt } = ctx;
    const entry = rt.tabs[tabId];
    if (!entry) return;
    if (!isWindowClosing && rt.activeTab[windowId] === tabId) {
      (rt.closed ??= {})[windowId] = closedInfo(ctx, windowId, entry);
    }
    delete rt.tabs[tabId];
    if (isWindowClosing) {
      // ブラウザ終了やウィンドウを閉じた場合は、復元に備えて所属を控えておく
      if (rt.activeTab[windowId] === tabId) entry.seen = Date.now();
      if (M.isWebUrl(entry.url)) rt.pool = [{ ...entry, closedAt: Date.now() }, ...rt.pool].slice(0, M.MAX_POOL);
    } else if (!entry.itemId) {
      M.addToArchive(state, { ...entry, title: entry.name || entry.title });
    }
  }).catch(ignore);
});

chrome.tabs.onAttached.addListener((tabId, { newWindowId }) => {
  mutate((ctx) => separate(ctx, tabId, newWindowId)).catch(ignore);
});

chrome.tabs.onReplaced.addListener((addedId, removedId) => {
  mutate(({ rt }) => {
    if (!rt.tabs[removedId]) return;
    rt.tabs[addedId] = rt.tabs[removedId];
    delete rt.tabs[removedId];
  }).catch(ignore);
});

chrome.windows.onCreated.addListener(() => {
  mutate(({ rt }) => {
    rt.poolUntil = Math.max(rt.poolUntil, Date.now() + 10_000);
  }).catch(ignore);
});

chrome.windows.onRemoved.addListener((windowId) => {
  mutate(({ rt }) => {
    delete rt.activeSpace[windowId];
    delete rt.activeTab[windowId];
    delete rt.closed?.[windowId];
    for (const key of Object.keys(rt.lastTab)) if (key.startsWith(`${windowId}:`)) delete rt.lastTab[key];
  }).catch(ignore);
});

chrome.alarms.onAlarm.addListener(({ name }) => {
  if (name !== ALARM) return;
  mutate(async (ctx) => {
    // 起動直後は復元と照合している最中なので、控えを減らさない
    if (Date.now() > ctx.rt.poolUntil) ctx.rt.pool = M.freshPool(ctx.rt.pool);
    const stale = (await clearableTabs(ctx, {})).filter((t) => M.isStale(ctx.rt.tabs[t.id], ctx.state.settings));
    if (stale.length) await chrome.tabs.remove(stale.map((t) => t.id));
  }).catch(ignore);
});

let copying = Promise.resolve();
function copyUrl(tab) {
  copying = copying
    .then(async () => {
      const text = tab.url || tab.pendingUrl;
      if (!text) return;
      await chrome.offscreen.createDocument({
        url: 'offscreen.html',
        reasons: ['CLIPBOARD'],
        justification: 'ショートカットで現在のページの URL をコピーするため',
      });
      const copied = await chrome.runtime.sendMessage({ type: 'offscreen-copy', text }).finally(() => chrome.offscreen.closeDocument());
      if (!copied) return;
      chrome.runtime.sendMessage({ type: 'copied', windowId: tab.windowId }).catch(ignore); // パネルが閉じていれば届かない
      await chrome.action.setBadgeText({ tabId: tab.id, text: '✓' });
      setTimeout(() => chrome.action.setBadgeText({ tabId: tab.id, text: '' }).catch(ignore), 1500);
    })
    .catch(console.error);
}

chrome.commands.onCommand.addListener((command, tab) => {
  if (command === 'copy-url') return void (tab && copyUrl(tab));
  mutate(async (ctx) => {
    const windowId = tab?.windowId ?? (await chrome.windows.getLastFocused()).id;
    if (command === 'next-space') return stepSpace(ctx, windowId, 1);
    if (command === 'prev-space') return stepSpace(ctx, windowId, -1);
    if (command === 'clear-today') return clearToday(ctx, windowId);
    if (command === 'reset-pin') return tab && actions.resetTab(ctx, { tabId: tab.id });
    if (command === 'last-tab') {
      const tabs = (await chrome.tabs.query({ windowId })).filter((t) => !t.active && ctx.rt.tabs[t.id]);
      tabs.sort((a, b) => ctx.rt.tabs[b.id].seen - ctx.rt.tabs[a.id].seen);
      if (tabs[0]) await chrome.tabs.update(tabs[0].id, { active: true });
    }
    if (command === 'toggle-pin' && tab) {
      const spaceId = M.activeSpaceId(ctx.state, ctx.rt, windowId);
      const itemId = ctx.rt.tabs[tab.id]?.itemId;
      if (itemId) await actions.unpinItem(ctx, { itemId, windowId });
      else pinTab(ctx, tab, { section: 'pinned', spaceId });
    }
  }).catch(ignore);
});

chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(console.error);
chrome.alarms.get(ALARM).then((a) => a ?? chrome.alarms.create(ALARM, { periodInMinutes: 5 }));
chrome.runtime.onStartup.addListener(() => mutate(ignore));
chrome.runtime.onInstalled.addListener(() => mutate(ignore));
