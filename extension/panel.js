import * as M from './lib/model.js';
import { parseArc, planImport, countLinks } from './lib/arc.js';
import { createBackup, readBackup, countSkipped } from './lib/backup.js';
import { createSwipe, IDLE_MS } from './lib/swipe.js';

const $ = (sel, root = document) => root.querySelector(sel);
const windowId = (await chrome.windows.getCurrent()).id;

const GROUP_COLORS = {
  grey: '#7b8190', blue: '#3b82f6', red: '#e5484d', yellow: '#d9a406', green: '#30a46c',
  pink: '#e0559a', purple: '#9457e8', cyan: '#12a5bd', orange: '#ee7b30',
};
const SPACE_COLORS = {
  violet: '#7c5cf5', blue: '#2f7df6', teal: '#0fa3a3', green: '#2f9e58',
  amber: '#d99a06', orange: '#e8702a', rose: '#e0487f', slate: '#64748b',
};

let state, rt, tabs = [], groups = [];
let editing = false; // 名前の編集中は再描画を止める
let drag = null;
let dirty = false;
let unfolding = null; // 開いた直後の見出しのキー。現れた中身を広げながら見せる

// ---- 通信 ------------------------------------------------------------------

async function send(type, payload = {}) {
  let res;
  try {
    res = await chrome.runtime.sendMessage({ type, windowId, ...payload });
  } catch {
    res = { error: 'Dilike と通信できませんでした。パネルを開き直してください' };
  }
  if (!res?.ok) {
    toast(res?.error ?? '操作に失敗しました');
    return undefined;
  }
  return res.result ?? true;
}

/** Chrome API を直接呼ぶ操作の失敗を通知する */
const attempt = (promise) => promise.catch((e) => toast(e.message));

// ---- データ取得と描画 --------------------------------------------------------

async function refresh() {
  const [local, session, t, g] = await Promise.all([
    chrome.storage.local.get('state'),
    chrome.storage.session.get('runtime'),
    chrome.tabs.query({ windowId }),
    chrome.tabGroups.query({ windowId }),
  ]);
  if (!local.state || !session.runtime) return;
  state = local.state;
  rt = session.runtime;
  tabs = t;
  groups = g;
  render();
}

let scheduled = false;
function schedule() {
  if (scheduled) return;
  scheduled = true;
  setTimeout(() => {
    scheduled = false;
    refresh();
  }, 30);
}

const spaceId = () => M.activeSpaceId(state, rt, windowId);
const currentSpace = () => M.getSpace(state, spaceId());
const entryOf = (tab) => rt.tabs[tab.id] ?? {};
const tabOfItem = (id) => tabs.find((t) => entryOf(t).itemId === id);
const tabTitle = (tab) => entryOf(tab).name || (M.isNewTab(tab.pendingUrl || tab.url) ? '新しいタブ' : tab.title || tab.url);
const itemTitle = (item) => item.name || item.title;
const inSplit = (tab) => (tab?.splitViewId ?? -1) !== -1;

function favicon(url, live) {
  if (live?.startsWith('data:')) return live; // 未読バッジなど動的なアイコンはそのまま使う
  if (!url) return '';
  return `${chrome.runtime.getURL('/_favicon/')}?pageUrl=${encodeURIComponent(url)}&size=32`;
}

const tabView = (tab) => ({
  tabId: tab.id,
  title: tabTitle(tab),
  icon: favicon(tab.url || tab.pendingUrl, tab.favIconUrl),
  active: tab.active,
  asleep: Boolean(tab.discarded),
  sound: tab.mutedInfo?.muted ? 'mute' : tab.audible ? 'sound' : '',
});

function itemView(item, depth = 0) {
  const tab = tabOfItem(item.id);
  return {
    kind: 'item', key: `i${item.id}`, itemId: item.id, depth,
    ...(tab ? tabView(tab) : { icon: favicon(item.url), active: false, asleep: true, sound: '' }),
    title: itemTitle(item),
    open: Boolean(tab),
    drifted: Boolean(tab) && M.hasDrifted(item, tab.url),
    split: inSplit(tab),
  };
}

// 閉じた見出しの中に何があるか。中身を隠しても、表示中のタブの居場所が分かるようにする
const within = (inner) => (inner.some((t) => t?.active) ? 'active' : inner.some(Boolean) ? 'open' : undefined);

function pinnedRows(space) {
  const rows = [];
  const add = (items, depth) => {
    for (const item of items) {
      if (item.type !== 'folder') {
        rows.push(itemView(item, depth));
        continue;
      }
      const inner = M.links(item.children);
      rows.push({
        kind: 'folder', key: `f${item.id}`, itemId: item.id, title: item.name, open: !item.collapsed, count: inner.length, depth,
        within: item.collapsed ? within(inner.map((child) => tabOfItem(child.id))) : undefined,
      });
      if (!item.collapsed) add(item.children, depth + 1);
    }
  };
  add(space.items, 0);
  return rows;
}

function todayTabs() {
  const list = tabs.filter((t) => !entryOf(t).itemId && M.spaceOfTab(state, entryOf(t)) === spaceId());
  return state.settings.newestFirst ? list.reverse() : list;
}

function todayRows() {
  const rows = [];
  const list = todayTabs();
  const seenGroups = new Set();
  const seenTabs = new Set();
  for (const tab of list) {
    if (seenTabs.has(tab.id)) continue;
    const group = groups.find((g) => g.id === tab.groupId);
    if (group && !seenGroups.has(group.id)) {
      seenGroups.add(group.id);
      const members = list.filter((t) => t.groupId === group.id);
      rows.push({
        kind: 'group', key: `g${group.id}`, groupId: group.id, depth: 0, open: !group.collapsed,
        title: group.title || '名前のないグループ', color: group.color, count: members.length,
        within: group.collapsed ? within(members) : undefined,
      });
    }
    if (group?.collapsed) continue;
    const common = { depth: group ? 1 : 0, color: group?.color };
    const pair = inSplit(tab) ? list.filter((t) => t.splitViewId === tab.splitViewId) : [];
    if (pair.length > 1) {
      pair.sort((a, b) => a.index - b.index).forEach((t) => seenTabs.add(t.id));
      rows.push({ kind: 'split', key: `s${tab.splitViewId}`, tabId: tab.id, active: pair.some((t) => t.active), halves: pair.map(tabView), ...common });
    } else {
      rows.push({ kind: 'tab', key: `t${tab.id}`, split: inSplit(tab), ...tabView(tab), ...common });
    }
  }
  return rows;
}

// 同じ内容の行は DOM を使い回す。押している最中に行が差し替わるとクリックが失われるため。
const cache = new Map();
function sync(parent, views) {
  const nodes = views.map((view) => {
    const sig = JSON.stringify(view);
    const hit = cache.get(view.key);
    if (hit?.sig === sig) return hit.el;
    const el = buildRow(view);
    if (hit && hit.el.dataset.open !== el.dataset.open) turnHead(el, hit.el.dataset.open === 'true');
    cache.set(view.key, { sig, el });
    return el;
  });
  if (nodes.length !== parent.children.length || nodes.some((n, i) => n !== parent.children[i])) {
    const focused = document.activeElement?.closest?.('[data-key]');
    const key = parent.contains(focused) ? focused.dataset.key : null;
    const before = new Set(parent.children);
    parent.replaceChildren(...nodes);
    if (key) nodes.find((n) => n.dataset.key === key)?.querySelector('button')?.focus({ preventScroll: true });
    const head = unfolding && nodes.find((n) => n.dataset.key === unfolding);
    if (head?.dataset.open === 'true') {
      unfolding = null;
      fold(rowsUnder(head).filter((n) => !before.has(n)), true);
    }
  }
}

// ---- フォルダとグループの開閉アニメーション ------------------------------------------

const FOLD_MS = 180;
const EASE = 'cubic-bezier(.2, .7, .3, 1)';
const calm = matchMedia('(prefers-reduced-motion: reduce)');

/** 見出しの直後に続く、見出しより深い行。開いているときの中身 */
function rowsUnder(head) {
  const depth = Number(head.dataset.depth ?? 0);
  const rows = [];
  for (let el = head.nextElementSibling; el && Number(el.dataset.depth ?? 0) > depth; el = el.nextElementSibling) rows.push(el);
  return rows;
}

/** 行の高さを 0 から広げる、または 0 へ縮める。閉じるときは縮めた形のまま止めておく */
function fold(rows, opening) {
  if (calm.matches) return [];
  return rows.map((el) => {
    const { height, marginBottom } = getComputedStyle(el);
    const frames = [{ height: '0px', marginBottom: '0px', opacity: 0 }, { height, marginBottom, opacity: 1 }];
    el.classList.add('folding');
    const run = el.animate(opening ? frames : frames.reverse(), { duration: FOLD_MS, easing: EASE, fill: opening ? 'none' : 'forwards' });
    if (opening) run.finished.then(() => el.classList.remove('folding'), () => {});
    return run;
  });
}

/** 作り直した見出しで、矢印の回転とアイコンの切り替えを前の状態から動かす */
function turnHead(el, wasOpen) {
  if (calm.matches) return;
  const turn = (open) => ({ transform: `rotate(${open ? 90 : 0}deg)` });
  el.querySelector('.chevron')?.animate([turn(wasOpen), turn(!wasOpen)], { duration: FOLD_MS, easing: EASE });
  el.querySelector('.kind-icon')?.animate([{ transform: 'scale(.82)', opacity: 0.5 }, { transform: 'scale(1)', opacity: 1 }], { duration: FOLD_MS, easing: EASE });
}

/** 中身を縮めてから閉じる。開くときは、描画のときに中身を広げる */
async function toggleHead(t, apply) {
  const open = t.node.dataset.open === 'true';
  if (!open) {
    unfolding = t.node.dataset.key;
    if (!(await apply(true))) unfolding = null;
    return;
  }
  const runs = fold(rowsUnder(t.node), false);
  await Promise.all(runs.map((run) => run.finished.catch(() => {})));
  if (!(await apply(false))) runs.forEach((run) => run.cancel()); // 失敗したら中身を見せ直す
}

function render() {
  if (editing || drag) {
    dirty = true;
    return;
  }
  dirty = false;
  const space = currentSpace();
  const slide = prepareSlide(space.id);
  document.documentElement.dataset.color = space.color;
  showTextSize(M.clampTextSize(state.settings.textSize));
  $('#space-title').textContent = `${space.icon}  ${space.name}`;

  const favViews = state.favorites.map((f) => ({ ...itemView(f), kind: 'tile' }));
  sync($('#favorites'), favViews.length ? favViews : [{ kind: 'hint', key: 'hint-f', text: 'よく使うタブをここへドラッグ' }]);
  const pinned = pinnedRows(space);
  sync($('#pinned'), pinned.length ? pinned : [{ kind: 'hint', key: 'hint-p', text: '残しておきたいタブをここへドラッグ' }]);
  const today = todayRows();
  sync($('#today'), today);
  sync($('#spaces'), state.spaces.map((s) => ({ kind: 'space', key: `p${s.id}`, spaceId: s.id, icon: s.icon, title: s.name, active: s.id === space.id })));

  const live = new Set([...favViews, ...pinned, ...today].map((v) => v.key));
  for (const key of cache.keys()) if (!/^(p|hint)/.test(key) && !live.has(key)) cache.delete(key);
  slide?.();
}

// ---- DOM 生成 ----------------------------------------------------------------

function h(tag, props = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v === undefined || v === null) continue;
    if (k === 'data') Object.entries(v).forEach(([a, b]) => b !== undefined && (el.dataset[a] = b));
    else if (k in el) el[k] = v;
    else el.setAttribute(k, v);
  }
  el.append(...children.filter(Boolean));
  return el;
}

function icon(name, cls = '') {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('class', `icon ${cls}`);
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.append(document.createElementNS('http://www.w3.org/2000/svg', 'use'));
  svg.firstChild.setAttribute('href', `#i-${name}`);
  return svg;
}

const favImg = (src) => (src ? h('img', { className: 'fav', src, alt: '', draggable: false }) : icon('globe', 'fav'));
const rowBtn = (act, name, label, keep) =>
  h('button', { className: `row-btn${keep ? ' keep' : ''}`, title: label, 'aria-label': label, data: { act } }, icon(name));
const soundBtn = (v) => v.sound && rowBtn('mute', v.sound, v.sound === 'mute' ? 'ミュート解除' : 'ミュート', true);

function buildRow(v) {
  if (v.kind === 'hint') return h('div', { className: 'hint', data: { key: v.key } }, v.text);
  if (v.kind === 'space') {
    const el = h('button', { className: 'space-dot', title: v.title, 'aria-label': v.title, data: { key: v.key, space: v.spaceId, act: 'switch-space' } }, v.icon);
    el.setAttribute('aria-current', v.active);
    return el;
  }
  const data = { key: v.key, kind: v.kind, item: v.itemId, tab: v.tabId, group: v.groupId, active: v.active, open: v.open, asleep: v.asleep, depth: v.depth, within: v.within };
  if (v.kind === 'tile') {
    const el = h('button', { className: 'tile', title: v.title, 'aria-label': v.title, draggable: true, data: { ...data, act: 'open' } }, favImg(v.icon));
    if (v.active) el.setAttribute('aria-current', 'true');
    return el;
  }
  if (v.kind === 'split') {
    const row = h('div', { className: 'row split', data });
    for (const half of v.halves) {
      row.append(h('div', { className: 'half', data: { tab: half.tabId, kind: 'tab', active: half.active } },
        h('button', { className: 'main', title: half.title, data: { act: 'open' } }, favImg(half.icon), h('span', { className: 'title' }, half.title)),
        soundBtn(half), rowBtn('close', 'close', 'タブを閉じる')));
    }
    if (v.color) decorateGroup(row, v.color);
    return row;
  }
  const isHead = v.kind === 'folder' || v.kind === 'group';
  const main = h('button', { className: 'main', title: v.title, data: { act: isHead ? 'toggle' : 'open' } });
  if (isHead) main.setAttribute('aria-expanded', v.open);
  if (v.active || v.within === 'active') main.setAttribute('aria-current', 'true');
  if (v.kind === 'folder') main.append(icon(v.open ? 'folder-open' : 'folder', 'kind-icon'));
  else if (v.kind === 'group') main.append(h('span', { className: 'dot kind-icon' }));
  else main.append(favImg(v.icon));
  main.append(h('span', { className: 'title' }, v.title));
  if (v.split) main.append(icon('split'));
  if (isHead) main.append(h('span', { className: 'sub' }, String(v.count)), icon('chevron', 'chevron'));

  const row = h('div', { className: `row ${v.kind}`, draggable: true, data }, main, soundBtn(v));
  if (v.drifted) row.append(rowBtn('reset', 'reset', '固定した URL に戻る', true));
  if (v.kind === 'tab') row.append(rowBtn('close', 'close', 'タブを閉じる'));
  if (v.kind === 'item' && v.open) row.append(rowBtn('close', 'minus', '閉じる(固定は残ります)'));
  if (v.kind === 'item' && !v.open) row.append(rowBtn('remove', 'close', '固定から削除'));
  if (v.color) decorateGroup(row, v.color);
  return row;
}

function decorateGroup(row, color) {
  row.style.setProperty('--group', GROUP_COLORS[color]);
  if (row.dataset.depth === '1') row.classList.add('in-group');
}

// ---- クリック操作 --------------------------------------------------------------

function target(el) {
  const node = el.closest('[data-kind]');
  if (!node) return null;
  const { kind, item, tab, group } = node.dataset;
  return { node, kind, itemId: item, tabId: tab ? Number(tab) : undefined, groupId: group ? Number(group) : undefined };
}

async function unpin(itemId) {
  const title = itemTitle(M.locate(state, itemId).item);
  if (!(await send('unpinItem', { itemId }))) return;
  toast(`「${title}」を固定から外しました`);
}

async function clearToday() {
  const done = await send('clearToday');
  if (!done) return;
  const { count, batch } = done;
  if (!count) return toast('片付けるタブはありません');
  toast(`${count} 件のタブを片付けました`, '元に戻す', async () => {
    const { state: latest } = await chrome.storage.local.get('state');
    const ids = latest.archive.filter((a) => a.batch === batch).map((a) => a.id);
    send('restoreArchived', { ids });
  });
}

const clickActions = {
  open: (t) => (t.itemId ? send('openItem', { itemId: t.itemId }) : attempt(chrome.tabs.update(t.tabId, { active: true }))),
  close: (t) => send('closeTab', { tabId: t.tabId }),
  remove: (t) => unpin(t.itemId),
  reset: (t) => send('resetItem', { itemId: t.itemId }),
  mute: (t) => attempt(chrome.tabs.update(t.tabId, { muted: !tabs.find((x) => x.id === t.tabId)?.mutedInfo?.muted })),
  toggle: (t) =>
    toggleHead(t, (open) =>
      t.kind === 'folder'
        ? send('toggleFolder', { itemId: t.itemId })
        : attempt(chrome.tabGroups.update(t.groupId, { collapsed: !open }))),
  'new-tab': () => attempt(chrome.tabs.create({ windowId })),
  clear: clearToday,
  'new-folder': async (t) => {
    const id = await send('createFolder', { spaceId: spaceId(), folderId: t?.kind === 'folder' ? t.itemId : undefined });
    await refresh();
    const node = $(`[data-key="f${id}"]`);
    if (node) rename(target(node));
  },
  'switch-space': (_, el) => send('switchSpace', { spaceId: el.dataset.space }),
  'edit-space': () => openSpaceDialog(currentSpace()),
  'add-space': () => openSpaceDialog(null),
  archive: openArchive,
  settings: openSettings,
};

document.addEventListener('click', (e) => {
  const el = e.target.closest('[data-act]');
  if (el) clickActions[el.dataset.act]?.(target(el), el);
});

// 中クリックで閉じる、ダブルクリックで名前を変更
document.addEventListener('auxclick', (e) => {
  const t = target(e.target);
  if (e.button === 1 && t?.tabId) send('closeTab', { tabId: t.tabId });
});
document.addEventListener('dblclick', (e) => {
  const t = target(e.target);
  if (t && t.kind !== 'tile' && e.target.closest('.title') && !t.node.closest('.split')) rename(t);
});

function rename(t) {
  const title = $('.main', t.node);
  if (!title || editing) return;
  const group = groups.find((g) => g.id === t.groupId);
  const value = group ? group.title : t.itemId ? itemTitle(M.locate(state, t.itemId).item) : tabTitle(tabs.find((x) => x.id === t.tabId));
  const input = h('input', { className: 'rename', value, 'aria-label': '名前' });
  editing = true;
  t.node.draggable = false;
  title.hidden = true;
  title.after(input);
  input.focus();
  input.select();
  const finish = async (commit) => {
    if (!editing) return;
    editing = false;
    const name = input.value.trim();
    input.remove();
    title.hidden = false;
    t.node.draggable = true;
    if (commit && name !== value) {
      if (group) await attempt(chrome.tabGroups.update(group.id, { title: name }));
      else if (t.itemId) await send('renameItem', { itemId: t.itemId, name });
      else await send('renameTab', { tabId: t.tabId, name });
    }
    refresh();
  };
  input.addEventListener('keydown', (e) => {
    e.stopPropagation();
    if (e.isComposing) return;
    if (e.key === 'Enter') finish(true);
    if (e.key === 'Escape') finish(false);
  });
  input.addEventListener('blur', () => finish(true));
}

// ---- 右クリックメニュー ----------------------------------------------------------

const menu = $('#menu');

function showMenu(x, y, entries) {
  menu.replaceChildren(
    ...entries.filter(Boolean).map((entry) => {
      if (entry === '-') return h('hr');
      if (entry instanceof Node) return entry;
      const [label, run, danger] = entry;
      const btn = h('button', { role: 'menuitem', className: danger ? 'danger' : '' }, label);
      btn.addEventListener('click', () => {
        hideMenu();
        run();
      });
      return btn;
    }),
  );
  menu.hidden = false;
  menu.style.left = `${Math.max(4, Math.min(x, innerWidth - menu.offsetWidth - 4))}px`;
  menu.style.top = `${Math.max(4, Math.min(y, innerHeight - menu.offsetHeight - 4))}px`;
  $('button', menu)?.focus();
}
const hideMenu = () => (menu.hidden = true);

document.addEventListener('pointerdown', (e) => !menu.contains(e.target) && hideMenu());
addEventListener('blur', hideMenu);
menu.addEventListener('keydown', (e) => {
  const buttons = [...menu.querySelectorAll('button')];
  const i = buttons.indexOf(document.activeElement);
  if (e.key === 'ArrowDown') buttons[(i + 1) % buttons.length].focus();
  else if (e.key === 'ArrowUp') buttons[(i - 1 + buttons.length) % buttons.length].focus();
  else if (e.key === 'Escape') hideMenu();
  else return;
  e.preventDefault();
  e.stopPropagation();
});

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    toast('コピーできませんでした');
    return false;
  }
}

async function copyUrl(url) {
  const copied = await copyText(url);
  if (copied) toast('URL をコピーしました');
}

function splitEntry(t) {
  if (!chrome.tabs.createSplit) return null;
  const tab = tabs.find((x) => x.id === t.tabId);
  if (inSplit(tab)) return ['分割を解除', () => attempt(chrome.tabs.unsplit(tab.splitViewId))];
  if (tab?.active) return null;
  return ['表示中のタブと並べて表示', () => send('split', { tabId: t.tabId, itemId: t.itemId })];
}

const moveToSpaceEntries = (run) =>
  state.spaces.filter((s) => s.id !== spaceId()).map((s) => [`${s.icon} ${s.name} へ移動`, () => run(s.id)]);

function tabMenu(t) {
  const tab = tabs.find((x) => x.id === t.tabId);
  if (!tab) return [];
  return [
    ['固定する', () => send('pinTab', { tabId: tab.id, target: { section: 'pinned', spaceId: spaceId() } })],
    ['お気に入りに追加', () => send('pinTab', { tabId: tab.id, target: { section: 'favorites' } })],
    splitEntry(t),
    '-',
    ['名前を変更', () => rename(t)],
    ['URL をコピー', () => copyUrl(tab.url)],
    ['複製', () => attempt(chrome.tabs.duplicate(tab.id))],
    '-',
    tab.groupId === -1 && ['新しいグループに追加', () => attempt(chrome.tabs.group({ tabIds: tab.id, createProperties: { windowId } }))],
    ...groups.filter((g) => g.id !== tab.groupId).map((g) => [`グループ「${g.title || '名前なし'}」に追加`, () => attempt(chrome.tabs.group({ tabIds: tab.id, groupId: g.id }))]),
    tab.groupId !== -1 && ['グループから外す', () => attempt(chrome.tabs.ungroup(tab.id))],
    ...moveToSpaceEntries((id) => send('moveTabToSpace', { tabId: tab.id, spaceId: id })),
    '-',
    ['タブを閉じる', () => send('closeTab', { tabId: tab.id })],
  ];
}

function itemMenu(t) {
  const found = M.locate(state, t.itemId);
  if (!found) return [];
  const { item, section } = found;
  const tab = tabOfItem(item.id);
  const drifted = tab && M.hasDrifted(item, tab.url);
  return [
    drifted && ['固定した URL に戻る', () => send('resetItem', { itemId: item.id })],
    drifted && ['固定 URL を現在のページに更新', () => send('rebaseItem', { itemId: item.id })],
    splitEntry({ ...t, tabId: tab?.id }),
    t.kind !== 'tile' && ['名前を変更', () => rename(t)],
    ['URL をコピー', () => copyUrl(tab?.url ?? item.url)],
    '-',
    section === 'pinned'
      ? ['お気に入りに移動', () => send('moveItem', { itemId: item.id, target: { section: 'favorites' } })]
      : ['固定タブに移動', () => send('moveItem', { itemId: item.id, target: { section: 'pinned', spaceId: spaceId() } })],
    ...(section === 'pinned' ? moveToSpaceEntries((id) => send('moveItem', { itemId: item.id, target: { section: 'pinned', spaceId: id } })) : []),
    '-',
    tab && ['閉じる(固定は残す)', () => send('closeTab', { tabId: tab.id })],
    tab ? ['固定を解除', () => unpin(item.id)] : ['固定から削除', () => unpin(item.id), true],
  ];
}

function groupMenu(t) {
  const group = groups.find((g) => g.id === t.groupId);
  const members = tabs.filter((x) => x.groupId === t.groupId);
  const swatches = h('div', { className: 'swatches' });
  for (const [name, color] of Object.entries(GROUP_COLORS)) {
    const b = h('button', { className: 'swatch', title: name, 'aria-label': name });
    b.style.setProperty('--c', color);
    b.setAttribute('aria-pressed', group?.color === name);
    b.addEventListener('click', () => {
      hideMenu();
      attempt(chrome.tabGroups.update(t.groupId, { color: name }));
    });
    swatches.append(b);
  }
  return [
    ['フォルダとして固定', () => send('pinGroup', { groupId: t.groupId, target: { section: 'pinned', spaceId: spaceId() } })],
    ['名前を変更', () => rename(t)],
    swatches,
    '-',
    ['グループを解除', () => attempt(chrome.tabs.ungroup(members.map((x) => x.id)))],
    ['グループのタブを閉じる', () => attempt(chrome.tabs.remove(members.map((x) => x.id))), true],
  ];
}

const folderMenu = (t) => [
  ['名前を変更', () => rename(t)],
  M.folderLevel(state, t.itemId) < M.MAX_FOLDER_DEPTH && ['この中にフォルダを作成', () => clickActions['new-folder'](t)],
  ['フォルダを解除(中身は残す)', () => send('dissolveFolder', { itemId: t.itemId })],
];

document.addEventListener('contextmenu', (e) => {
  if (e.target.closest('input, dialog')) return;
  e.preventDefault();
  if (e.target.closest('.menu')) return;
  const dot = e.target.closest('.space-dot');
  if (dot) return showMenu(e.clientX, e.clientY, [['スペースを編集', () => openSpaceDialog(M.getSpace(state, dot.dataset.space))]]);
  const t = target(e.target);
  if (!t) {
    return showMenu(e.clientX, e.clientY, [
      ['新しいタブ', clickActions['new-tab']], ['フォルダを作成', () => clickActions['new-folder']()], ['スペースを編集', clickActions['edit-space']],
    ]);
  }
  const build = { tab: tabMenu, item: itemMenu, tile: itemMenu, group: groupMenu, folder: folderMenu, split: () => [] }[t.kind];
  const entries = build(t);
  if (entries.length) showMenu(e.clientX, e.clientY, entries);
});

// ---- ドラッグ & ドロップ ----------------------------------------------------------

function resolveDrop(e) {
  const dot = e.target.closest('.space-dot');
  if (dot) {
    const id = dot.dataset.space;
    return {
      el: dot, cls: 'drop-into',
      run: () => {
        if (drag.kind === 'tab') return send('moveTabToSpace', { tabId: drag.tabId, spaceId: id });
        if (drag.kind === 'group') return send('moveGroupToSpace', { groupId: drag.groupId, spaceId: id });
        return place({ section: 'pinned', spaceId: id });
      },
    };
  }
  const zone = e.target.closest('[data-zone]')?.dataset.zone;
  if (!zone) return null;
  const over = target(e.target);
  if (over?.node === drag.node) return null;

  const row = over?.node.closest('.row, .tile');
  const box = row?.getBoundingClientRect();
  const ratio = !box ? 0 : zone === 'favorites' ? (e.clientX - box.left) / box.width : (e.clientY - box.top) / box.height;
  const after = ratio > 0.5;
  const edge = { el: row, cls: after ? 'drop-after' : 'drop-before' };
  const block = drag.kind === 'folder' || drag.kind === 'group'; // フォルダの中には入れられないもの

  if (zone === 'favorites') {
    if (block) return null;
    if (!over) return { el: $('#favorites'), cls: 'drop-into', run: () => place({ section: 'favorites' }) };
    return { ...edge, run: () => place({ section: 'favorites', refId: over.itemId, after }) };
  }
  if (zone === 'pinned') {
    const base = { section: 'pinned', spaceId: spaceId() };
    if (!over) return { el: $('#pinned'), cls: 'drop-into', run: () => place(base) };
    // フォルダやグループ(固定するとフォルダになる)は、入れられる階層に限りがある
    const moving = drag.kind === 'folder' ? M.locate(state, drag.itemId)?.item : drag.kind === 'group' ? { type: 'folder', children: [] } : null;
    const fits = (folderId) => !M.nestError(state, moving, folderId);
    const open = over.node.dataset.open === 'true';
    if (over.kind === 'folder' && ratio > 0.25 && (ratio < 0.75 || open)) {
      // 入れると深すぎるときは、隣に置き換えず受け付けない。隣に置くなら見出しの端へ
      return fits(over.itemId) ? { el: row, cls: 'drop-into', run: () => place({ ...base, folderId: over.itemId }) } : null;
    }
    const folder = M.locate(state, over.itemId)?.folder;
    if (!fits(folder?.id)) return null;
    return { ...edge, run: () => place({ ...base, folderId: folder?.id, refId: over.itemId, after }) };
  }
  if (block) return null;
  if (drag.kind !== 'tab') return { el: $('#today'), cls: 'drop-into', run: () => send('unpinItem', { itemId: drag.itemId, open: true }) };
  if (!over) return null;
  if (over.kind === 'group') {
    return { el: row, cls: 'drop-into', run: () => attempt(chrome.tabs.group({ tabIds: drag.tabId, groupId: over.groupId })) };
  }
  return { ...edge, run: () => send('moveTab', { tabId: drag.tabId, refTabId: over.tabId, after }) };
}

function place(where) {
  if (drag.kind === 'tab') return send('pinTab', { tabId: drag.tabId, target: where });
  if (drag.kind === 'group') return send('pinGroup', { groupId: drag.groupId, target: where });
  return send('moveItem', { itemId: drag.itemId, target: where });
}

let mark = null;
function setMark(next) {
  if (mark && (mark.el !== next?.el || mark.cls !== next?.cls)) mark.el.classList.remove(mark.cls);
  mark = next;
  mark?.el.classList.add(mark.cls);
}

document.addEventListener('dragstart', (e) => {
  const t = target(e.target);
  if (!t || t.node.closest('.split') || editing) return e.preventDefault();
  drag = t;
  e.dataTransfer.effectAllowed = 'move';
  e.dataTransfer.setData('text/plain', t.node.textContent);
  requestAnimationFrame(() => t.node.classList.add('dragging'));
});
document.addEventListener('dragover', (e) => {
  if (!drag) return;
  setMark(resolveDrop(e));
  if (mark) e.preventDefault();
});
document.addEventListener('drop', (e) => {
  if (!drag) return;
  e.preventDefault();
  resolveDrop(e)?.run();
});
document.addEventListener('dragend', () => {
  setMark(null);
  drag?.node.classList.remove('dragging');
  drag = null;
  if (dirty) refresh();
});

// ---- 検索 / コマンドバー -----------------------------------------------------------

const search = $('#search');
const results = $('#results');
let hits = [];
let selected = 0;

function findHits(text) {
  const words = text.toLowerCase().split(/\s+/).filter(Boolean);
  const matches = (...fields) => words.every((w) => fields.some((f) => f?.toLowerCase().includes(w)));
  const list = [];
  for (const tab of tabs) {
    if (entryOf(tab).itemId || !matches(tabTitle(tab), tab.url)) continue;
    const space = M.getSpace(state, M.spaceOfTab(state, entryOf(tab)));
    list.push({ title: tabTitle(tab), icon: favicon(tab.url, tab.favIconUrl), sub: `${space.icon} 開いているタブ`, run: () => attempt(chrome.tabs.update(tab.id, { active: true })) });
  }
  const addItem = (item, sub) => {
    if (matches(item.name, item.title, item.url)) list.push({ title: itemTitle(item), icon: favicon(item.url), sub, run: () => send('openItem', { itemId: item.id }) });
  };
  state.favorites.forEach((f) => addItem(f, 'お気に入り'));
  for (const s of state.spaces) M.links(s.items).forEach((i) => addItem(i, `${s.icon} 固定`));
  for (const a of state.archive.filter((x) => matches(x.title, x.url)).slice(0, 5)) {
    list.push({ title: a.title, icon: favicon(a.url), sub: 'アーカイブ', run: () => send('restoreArchived', { ids: [a.id] }) });
  }
  const url = M.parseUrlInput(text);
  const go = url
    ? { title: url, name: 'globe', sub: '開く', run: () => attempt(chrome.tabs.create({ url, windowId })) }
    : { title: text.trim(), name: 'search', sub: 'ウェブ検索', run: () => attempt(chrome.search.query({ text: text.trim(), disposition: 'NEW_TAB' })) };
  return url ? [go, ...list.slice(0, 20)] : [...list.slice(0, 20), go];
}

function renderResults() {
  const text = search.value;
  const open = Boolean(text.trim());
  results.hidden = !open;
  $('#sidebar').hidden = open;
  search.setAttribute('aria-expanded', open);
  if (!open) return search.removeAttribute('aria-activedescendant');
  hits = findHits(text);
  selected = Math.min(selected, hits.length - 1);
  results.replaceChildren(
    ...hits.map((hit, i) => {
      const row = h('div', { className: 'row', id: `hit-${i}`, role: 'option', data: { active: i === selected } },
        h('div', { className: 'main', title: hit.title }, hit.name ? icon(hit.name) : favImg(hit.icon), h('span', { className: 'title' }, hit.title), h('span', { className: 'sub' }, hit.sub)));
      row.setAttribute('aria-selected', i === selected);
      row.addEventListener('click', () => choose(i));
      return row;
    }),
  );
  search.setAttribute('aria-activedescendant', `hit-${selected}`);
  results.children[selected]?.scrollIntoView({ block: 'nearest' });
}

function choose(i) {
  const hit = hits[i];
  search.value = '';
  selected = 0;
  renderResults();
  hit?.run();
}

search.addEventListener('input', () => {
  selected = 0;
  renderResults();
});
search.addEventListener('keydown', (e) => {
  if (e.isComposing) return; // 日本語変換の確定 Enter では実行しない
  if (e.key === 'ArrowDown') selected = (selected + 1) % hits.length;
  else if (e.key === 'ArrowUp') selected = (selected - 1 + hits.length) % hits.length;
  else if (e.key === 'Enter') return search.value.trim() && choose(selected);
  else if (e.key === 'Escape') search.value = '';
  else return;
  e.preventDefault();
  renderResults();
});
document.addEventListener('keydown', (e) => {
  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
    e.preventDefault();
    search.focus();
    search.select();
  }
  if ((e.metaKey || e.ctrlKey) && e.shiftKey && e.key.toLowerCase() === 'c') {
    e.preventDefault();
    const tab = tabs.find((t) => t.active);
    if (tab) copyUrl(tab.url || tab.pendingUrl);
  }
  if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'b') {
    e.preventDefault();
    const tab = tabs.find((t) => t.active);
    if (tab) send('resetTab', { tabId: tab.id });
  }
});

// ---- 横スワイプでスペース切り替え ------------------------------------------------------

// 指の動きに合わせて一覧を動かし、切り替わったら前後のスペースを入れ替わりに滑らせる。
// お気に入りは全スペース共通なので動かさない。

const view = $('#space-view');
const SLIDE = { duration: 320, easing: 'cubic-bezier(.22, .8, .24, 1)' };
let shown = null; // 表示中のスペース
let offset = 0; // スワイプで動かしている量
let direction = 0; // スワイプで決まった向き
let settleTimer;

function setOffset(x) {
  offset = x;
  view.style.transform = x ? `translateX(${x}px)` : '';
}

/** 切り替わらなかったときに元の位置へ戻す */
function settle() {
  direction = 0;
  if (!offset) return;
  const from = offset;
  setOffset(0);
  view.animate([{ transform: `translateX(${from}px)` }, { transform: 'none' }], { ...SLIDE, duration: 200 });
}

/** スペースが変わるなら、描き替える前の姿を写し取り、描き替えた後に呼ぶ関数を返す */
function prepareSlide(nextId) {
  const previous = shown;
  shown = nextId;
  if (!previous || previous === nextId) return null;
  const index = (id) => state.spaces.findIndex((s) => s.id === id);
  const dir = direction || (index(nextId) > index(previous) ? 1 : -1);
  const from = offset;
  clearTimeout(settleTimer);
  direction = 0;
  setOffset(0);
  document.querySelectorAll('.leaving').forEach((el) => el.remove());
  view.getAnimations().forEach((a) => a.cancel());
  if (calm.matches) return null;

  const old = view.cloneNode(true);
  old.removeAttribute('id');
  old.querySelectorAll('[id]').forEach((el) => el.removeAttribute('id'));
  old.classList.add('leaving');
  old.inert = true;
  old.style.top = `${view.offsetTop}px`;
  return () => {
    const width = view.offsetWidth + 16;
    view.after(old);
    view.animate([{ transform: `translateX(${dir * width + from}px)` }, { transform: 'none' }], SLIDE);
    old.animate([{ transform: `translateX(${from}px)` }, { transform: `translateX(${-dir * width}px)` }], { ...SLIDE, fill: 'forwards' })
      .finished.then(() => old.remove(), () => {});
  };
}

const swipe = createSwipe();
document.addEventListener('wheel', (e) => {
  if (Math.abs(e.deltaX) <= Math.abs(e.deltaY) || e.target.closest('dialog, .menu')) return;
  const bar = $('#spaces');
  if (bar.contains(e.target) && bar.scrollWidth > bar.clientWidth) return; // 並びきらないときは欄のスクロールを優先
  e.preventDefault();
  if (!state || editing || drag) return;
  const move = swipe(e.deltaX, e.timeStamp);
  if (move.offset === null) return;
  clearTimeout(settleTimer);
  if (!calm.matches) setOffset(-move.offset);
  if (move.step && state.spaces.length > 1) {
    direction = move.step;
    send('stepSpace', { step: move.step });
    settleTimer = setTimeout(settle, 1000); // 切り替えに失敗した場合の保険
  } else {
    settleTimer = setTimeout(settle, IDLE_MS + 20);
  }
}, { passive: false });

// ---- ダイアログ ------------------------------------------------------------------

document.addEventListener('click', (e) => e.target.closest('[data-close]')?.closest('dialog').close());

const spaceDialog = $('#space-dialog');
const spaceForm = $('form', spaceDialog);
let editedSpace = null;
for (const name of M.COLORS) {
  const input = h('input', { type: 'radio', name: 'color', value: name, title: name, 'aria-label': name });
  input.style.setProperty('--c', SPACE_COLORS[name]);
  $('.swatches', spaceForm).append(input);
}

function openSpaceDialog(space) {
  editedSpace = space;
  $('#space-dialog-title').textContent = space ? 'スペースを編集' : 'スペースを追加';
  spaceForm.elements.name.value = space?.name ?? '';
  spaceForm.elements.icon.value = space?.icon ?? '✨';
  spaceForm.elements.color.value = space?.color ?? M.COLORS[state.spaces.length % M.COLORS.length];
  $('#delete-space').hidden = !space || state.spaces.length < 2;
  spaceDialog.showModal();
  spaceForm.elements.name.focus();
}

spaceForm.addEventListener('submit', () => {
  const data = Object.fromEntries(new FormData(spaceForm));
  if (editedSpace) send('updateSpace', { spaceId: editedSpace.id, ...data });
  else send('createSpace', data);
});
$('#delete-space').addEventListener('click', async () => {
  const count = M.links(editedSpace.items).length;
  if (!confirm(`「${editedSpace.name}」を削除しますか?\n固定タブ ${count} 件も削除され、元に戻せません。開いているタブは隣のスペースへ移ります。`)) return;
  spaceDialog.close();
  send('deleteSpace', { spaceId: editedSpace.id });
});

const archiveDialog = $('#archive-dialog');
const timeFormat = new Intl.DateTimeFormat('ja', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });

function openArchive() {
  $('#archive-filter').value = '';
  renderArchive();
  archiveDialog.showModal();
}
function renderArchive() {
  const q = $('#archive-filter').value.trim().toLowerCase();
  const list = state.archive.filter((a) => !q || `${a.title} ${a.url}`.toLowerCase().includes(q));
  $('#archive-clear').disabled = !state.archive.length;
  $('#archive-list').replaceChildren(
    ...(list.length
      ? list.map((a) => {
          const row = h('div', { className: 'row' },
            h('button', { className: 'main', title: a.url }, favImg(favicon(a.url)), h('span', { className: 'title' }, a.title), h('span', { className: 'sub' }, timeFormat.format(a.archivedAt))),
            rowBtn(undefined, 'close', 'アーカイブから削除'));
          $('.main', row).addEventListener('click', () => {
            archiveDialog.close();
            send('restoreArchived', { ids: [a.id] });
          });
          $('.row-btn', row).addEventListener('click', () => send('deleteArchived', { ids: [a.id] }));
          return row;
        })
      : [h('div', { className: 'empty' }, q ? '一致するタブはありません' : '閉じたタブがここに残ります')]),
  );
}
$('#archive-filter').addEventListener('input', renderArchive);
$('#archive-clear').addEventListener('click', () => confirm('アーカイブをすべて消去しますか?') && send('deleteArchived'));

const sizeInput = $('#set-size');
Object.assign(sizeInput, { min: M.TEXT_SIZE.min, max: M.TEXT_SIZE.max });
function showTextSize(size) {
  document.documentElement.style.setProperty('--size', `${size}px`);
}
const labelSize = () => ($('#size-value').textContent = `${sizeInput.value} px${Number(sizeInput.value) === M.TEXT_SIZE.default ? '(標準)' : ''}`);
sizeInput.addEventListener('input', () => {
  state.settings.textSize = Number(sizeInput.value); // 動かしている間も、その場で見た目に反映する
  showTextSize(state.settings.textSize);
  labelSize();
});
sizeInput.addEventListener('change', () => send('setSettings', { settings: { textSize: Number(sizeInput.value) } }));

function openSettings() {
  sizeInput.value = M.clampTextSize(state.settings.textSize);
  labelSize();
  $('#set-archive').value = String(state.settings.archiveAfterMinutes);
  $('#set-newest').checked = state.settings.newestFirst;
  $('#settings-dialog').showModal();
}
$('#set-archive').addEventListener('change', (e) => send('setSettings', { settings: { archiveAfterMinutes: Number(e.target.value) } }));
$('#set-newest').addEventListener('change', (e) => send('setSettings', { settings: { newestFirst: e.target.checked } }));
const openSideSetting = () => attempt(chrome.tabs.create({ url: 'chrome://settings/appearance', windowId }));
$('#open-side').addEventListener('click', openSideSetting);
$('#open-side-setting').addEventListener('click', openSideSetting);
$('#dismiss-side-hint').addEventListener('click', () => {
  localStorage.setItem('sideHintDismissed', '1');
  updateSideHint();
});

/** パネルが右側にある間だけ、左側に置く方法を案内する (Chrome 140+) */
let sideTimer;
async function updateSideHint() {
  const layout = await chrome.sidePanel.getLayout?.();
  const show = layout?.side === 'right' && localStorage.getItem('sideHintDismissed') !== '1';
  $('#side-hint').hidden = !show;
  clearTimeout(sideTimer);
  if (show) sideTimer = setTimeout(updateSideHint, 1000); // 左右の変更を知らせるイベントがないため、案内中だけ確認する
}

$('#open-shortcuts').addEventListener('click', () => chrome.tabs.create({ url: 'chrome://extensions/shortcuts', windowId }));

// バックアップ

const previewLine = (label, value) => h('li', {}, h('span', {}, label), h('span', {}, value));
const restoreDialog = $('#restore-dialog');
let pendingBackup = null;

$('#export-backup').addEventListener('click', () => {
  const now = new Date();
  const day = [now.getFullYear(), now.getMonth() + 1, now.getDate()].map((n) => String(n).padStart(2, '0')).join('-');
  const url = URL.createObjectURL(new Blob([JSON.stringify(createBackup(state, now), null, 2)], { type: 'application/json' }));
  h('a', { href: url, download: `dilike-backup-${day}.json` }).click();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
  toast('バックアップを書き出しました');
});
$('#pick-backup').addEventListener('click', () => $('#backup-file').click());
$('#backup-file').addEventListener('change', async (e) => {
  const file = e.target.files[0];
  if (!file) return;
  const content = await file.text();
  e.target.value = '';
  let next;
  try {
    pendingBackup = JSON.parse(content);
    next = readBackup(pendingBackup);
  } catch (error) {
    toast(error instanceof SyntaxError ? 'JSON として読み取れませんでした' : error.message);
    return;
  }
  const made = new Date(pendingBackup.exportedAt);
  const skipped = countSkipped(pendingBackup, next);
  $('#restore-preview').replaceChildren(h('ul', {},
    Number.isNaN(made.getTime()) ? null : previewLine('作成日時', made.toLocaleString('ja')),
    previewLine('お気に入り', `${next.favorites.length} 件`),
    ...next.spaces.map((s) => previewLine(`${s.icon} ${s.name}`, `固定 ${countLinks(s.items)} 件`)),
    previewLine('アーカイブ', `${next.archive.length} 件`)),
    skipped ? h('p', { className: 'note' }, `開けない種類の URL など ${skipped} 件は復元できません。`) : '');
  $('#settings-dialog').close();
  restoreDialog.showModal();
});
$('#run-restore').addEventListener('click', async () => {
  restoreDialog.close();
  const before = await send('restoreBackup', { backup: pendingBackup });
  if (!before) return;
  toast('バックアップから復元しました', '元に戻す', () => send('restoreBackup', { backup: createBackup(before.state), owners: before.owners }));
});

const importDialog = $('#import-dialog');
const isMac = navigator.userAgentData?.platform === 'macOS';
const ARC_PATH = isMac
  ? '~/Library/Application Support/Arc/StorableSidebar.json'
  : '%LOCALAPPDATA%\\Packages\\TheBrowserCompany.Arc_ttt1ap7aakyb4\\LocalCache\\Local\\Arc\\StorableSidebar.json';
let parsedArc = null;

$('#import-hint').textContent = isMac
  ? 'ファイル選択の画面で ⌘⇧G を押し、貼り付けて開きます。'
  : 'ファイル選択の画面で「ファイル名」の欄に貼り付けて開きます。';

function resetImport() {
  parsedArc = null;
  $('#arc-file').value = ''; // 同じファイルを選び直しても change が起きるようにする
  $('#import-preview').replaceChildren();
  $('#run-import').disabled = true;
}

$('#open-import').addEventListener('click', () => {
  $('#settings-dialog').close();
  resetImport();
  importDialog.showModal();
});
$('#copy-arc-path').addEventListener('click', async (e) => {
  if (!(await copyText(ARC_PATH))) return;
  e.target.textContent = 'コピーしました';
  setTimeout(() => (e.target.textContent = '場所をコピー'), 2000);
});
$('#pick-arc').addEventListener('click', () => $('#arc-file').click());

$('#arc-file').addEventListener('change', async (e) => {
  const file = e.target.files[0];
  if (!file) return;
  const text = await file.text();
  resetImport();
  const preview = $('#import-preview');
  try {
    parsedArc = parseArc(JSON.parse(text));
  } catch (error) {
    preview.textContent = error instanceof SyntaxError ? 'JSON として読み取れませんでした' : error.message;
    return;
  }
  const plan = planImport(state, parsedArc);
  const note = (text) => h('p', { className: 'note' }, text);
  preview.append(
    h('ul', {},
      previewLine('お気に入り', `${plan.favorites.length} 件`),
      ...plan.spaces.map((s) => previewLine(`${s.icon} ${s.name}`, `固定 ${countLinks(s.items)} 件`))),
    ...[
      plan.overflow.length && note(`お気に入りの上限(${M.MAX_FAVORITES} 件)を超える ${plan.overflow.length} 件は固定タブに入ります。`),
      plan.today && note(`固定していない ${plan.today} 件はアーカイブに入ります。`),
      plan.alreadyImported && note(`取り込み済みのスペース ${plan.alreadyImported} 件は省きます。`),
      plan.skipped && note(`Arc の内部ページなど ${plan.skipped} 件は取り込めません。`),
    ].filter(Boolean),
  );
  $('#run-import').disabled = !(plan.spaces.length || plan.favorites.length || plan.overflow.length);
});
$('#run-import').addEventListener('click', async () => {
  $('#run-import').disabled = true;
  const done = await send('importArc', { parsed: parsedArc });
  importDialog.close();
  if (done) toast('Arc のデータを取り込みました');
});

let toastTimer;
function toast(message, action, run) {
  const el = $('#toast');
  el.replaceChildren(h('span', {}, message));
  if (action) {
    const btn = h('button', {}, action);
    btn.addEventListener('click', () => {
      el.hidden = true;
      run();
    });
    el.append(btn);
  }
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (el.hidden = true), action ? 8000 : 3500);
}

// ---- 起動 ----------------------------------------------------------------------

for (const name of ['onCreated', 'onUpdated', 'onActivated', 'onRemoved', 'onMoved', 'onAttached', 'onDetached', 'onReplaced']) {
  chrome.tabs[name].addListener(schedule);
}
for (const name of ['onCreated', 'onUpdated', 'onMoved', 'onRemoved']) chrome.tabGroups[name].addListener(schedule);
chrome.runtime.onMessage.addListener((msg) => {
  if (msg?.type === 'copied' && msg.windowId === windowId) toast('URL をコピーしました');
});
chrome.storage.onChanged.addListener(async (changes) => {
  if (!changes.state) return schedule(); // タブの動きだけなら、続けて届く通知とまとめて描く
  await refresh();
  if (archiveDialog.open) renderArchive();
});

await send('ping');
await Promise.all([refresh(), updateSideHint()]);
