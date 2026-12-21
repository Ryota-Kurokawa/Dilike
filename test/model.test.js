import test from 'node:test';
import assert from 'node:assert/strict';
import * as M from '../extension/lib/model.js';

const link = (id, url = `https://${id}.example/`) => ({ type: 'link', id, url, title: id });
const folder = (id, ...children) => ({ type: 'folder', id, name: id, children });
const setup = (...items) => {
  const state = M.defaultState();
  state.spaces[0].items = items;
  return { state, spaceId: state.spaces[0].id };
};
const ids = (list) => list.map((x) => x.id).join('');

test('固定タブの並べ替え: 前後どちらにも動かせる', () => {
  const { state, spaceId } = setup(link('a'), link('b'), link('c'));
  M.moveItem(state, 'a', { section: 'pinned', spaceId, refId: 'c', after: true });
  assert.equal(ids(state.spaces[0].items), 'bca');
  M.moveItem(state, 'a', { section: 'pinned', spaceId, refId: 'b', after: false });
  assert.equal(ids(state.spaces[0].items), 'abc');
});

test('移動に失敗したら元の位置に戻る', () => {
  const { state } = setup(link('a'), folder('f', link('x')), link('b'));
  assert.throws(() => M.moveItem(state, 'f', { section: 'favorites' }));
  assert.equal(ids(state.spaces[0].items), 'afb');
  state.favorites = Array.from({ length: M.MAX_FAVORITES }, (_, i) => link(`fav${i}`));
  assert.throws(() => M.moveItem(state, 'a', { section: 'favorites' }), /最大/);
  assert.equal(ids(state.spaces[0].items), 'afb');
});

test('上限に達したお気に入りの中でも並べ替えはできる', () => {
  const { state } = setup();
  state.favorites = Array.from({ length: M.MAX_FAVORITES }, (_, i) => link(`f${i}`));
  M.moveItem(state, 'f0', { section: 'favorites', refId: 'f2', after: true });
  assert.deepEqual(state.favorites.slice(0, 3).map((x) => x.id), ['f1', 'f2', 'f0']);
});

test('フォルダへの出し入れと解除', () => {
  const { state, spaceId } = setup(link('a'), folder('f', link('x')), link('b'));
  M.moveItem(state, 'a', { section: 'pinned', spaceId, folderId: 'f' });
  assert.equal(M.locate(state, 'a').folder.id, 'f');
  M.dissolveFolder(state, 'f');
  assert.equal(ids(state.spaces[0].items), 'xab');
});

test('フォルダは 3 階層まで入れ子にできる', () => {
  const { state, spaceId } = setup(folder('a', folder('b', folder('c', link('x')))), folder('d'), folder('e', folder('g')), link('y'));
  assert.equal(M.folderLevel(state, 'c'), 3);
  assert.equal(M.locate(state, 'x').folder.id, 'c');
  assert.deepEqual(M.locate(state, 'x').path.map((f) => f.id), ['a', 'b', 'c']);
  assert.deepEqual(M.links(state.spaces[0].items).map((x) => x.id), ['x', 'y']);

  // リンクは一番深いフォルダにも入る
  M.moveItem(state, 'y', { section: 'pinned', spaceId, folderId: 'c' });
  assert.equal(M.locate(state, 'y').folder.id, 'c');
  // 空のフォルダは 2 階層目の中まで入る
  M.moveItem(state, 'd', { section: 'pinned', spaceId, folderId: 'b' });
  assert.equal(M.folderLevel(state, 'd'), 3);
  assert.throws(() => M.insertItem(state, folder('z'), { section: 'pinned', spaceId, folderId: 'c' }), /3 階層/);
  // 中にフォルダを持つフォルダは、その分だけ浅い場所にしか入らない
  assert.throws(() => M.moveItem(state, 'e', { section: 'pinned', spaceId, folderId: 'b' }), /3 階層/);
  M.moveItem(state, 'e', { section: 'pinned', spaceId, folderId: 'a' });
  assert.equal(M.folderLevel(state, 'g'), 3);
});

test('フォルダを自分の中には移動できず、失敗しても元のまま', () => {
  const { state, spaceId } = setup(folder('a', folder('b')), link('x'));
  const before = structuredClone(state.spaces[0].items);
  assert.throws(() => M.moveItem(state, 'a', { section: 'pinned', spaceId, folderId: 'a' }), /自分の中/);
  assert.throws(() => M.moveItem(state, 'a', { section: 'pinned', spaceId, folderId: 'b' }), /自分の中/);
  assert.deepEqual(state.spaces[0].items, before);
});

test('入れ子のフォルダを解除すると、中身は 1 つ外側に残る', () => {
  const { state } = setup(folder('a', link('x'), folder('b', link('y'), folder('c')), link('z')));
  M.dissolveFolder(state, 'b');
  assert.equal(ids(M.locate(state, 'a').item.children), 'xycz');
  assert.equal(M.folderLevel(state, 'c'), 2);
});

test('moveIndex は取り除いた後の位置を返す', () => {
  assert.equal(M.moveIndex(0, 2, true), 2);
  assert.equal(M.moveIndex(0, 2, false), 1);
  assert.equal(M.moveIndex(3, 1, true), 2);
  assert.equal(M.moveIndex(3, 1, false), 1);
});

test('片付けの対象から、固定・表示中・グループ・再生中を除く', () => {
  const tab = { active: false, pinned: false, audible: false, groupId: -1, splitViewId: -1 };
  assert.equal(M.isClearable(tab, {}), true);
  assert.equal(M.isClearable(tab, undefined), false);
  assert.equal(M.isClearable(tab, { itemId: 'a' }), false);
  for (const over of [{ active: true }, { pinned: true }, { audible: true }, { groupId: 3 }]) {
    assert.equal(M.isClearable({ ...tab, ...over }, {}), false);
  }
  assert.equal(M.isClearable({ ...tab, splitViewId: 7 }, {}, new Set([7])), false);
});

test('自動アーカイブの期限判定。0 は無効', () => {
  const now = 1e12;
  assert.equal(M.isStale({ seen: now - 720 * 60_000 }, { archiveAfterMinutes: 720 }, now), true);
  assert.equal(M.isStale({ seen: now - 719 * 60_000 }, { archiveAfterMinutes: 720 }, now), false);
  assert.equal(M.isStale({ seen: 0 }, { archiveAfterMinutes: 0 }, now), false);
});

test('再起動時の復元: 同じ URL は 1 件ずつ対応し、消えた固定への参照は外れる', () => {
  const { state } = setup(link('a'));
  const pool = [{ url: 'https://a.example/', itemId: 'a' }, { url: 'https://a.example/', itemId: 'gone', spaceId: 's' }];
  assert.equal(M.takeFromPool(state, pool, 'https://a.example/').itemId, 'a');
  assert.deepEqual(M.takeFromPool(state, pool, 'https://a.example/'), { url: 'https://a.example/', spaceId: 's' });
  assert.equal(M.takeFromPool(state, pool, 'https://a.example/'), null);
});

test('URL と検索語の判別', () => {
  const cases = {
    'example.com': 'https://example.com', 'example.com/a?b=c': 'https://example.com/a?b=c', 'localhost:3000': 'http://localhost:3000',
    '127.0.0.1:8080/x': 'http://127.0.0.1:8080/x', 'https://a.b/': 'https://a.b/', '日本語.jp': 'https://日本語.jp',
    '東京 天気': null, 'react': null, 'node.js とは': null, '3.14': null, '': null,
  };
  for (const [input, expected] of Object.entries(cases)) assert.equal(M.parseUrlInput(input), expected, input);
});

test('固定 URL からの移動判定はハッシュを無視する', () => {
  assert.equal(M.hasDrifted({ url: 'https://a/x' }, 'https://a/x#top'), false);
  assert.equal(M.hasDrifted({ url: 'https://a/x' }, 'https://a/y'), true);
  assert.equal(M.hasDrifted({ url: 'https://a/x' }, ''), false);
});

test('文字サイズは範囲内に収め、未設定なら標準にする', () => {
  assert.deepEqual([5, 16.4, 99, undefined, 'x'].map(M.clampTextSize), [M.TEXT_SIZE.min, 16, M.TEXT_SIZE.max, 13, 13]);
});

test('片付けるのは、アーカイブから開き直せるタブと空のタブだけ', () => {
  const { state } = setup();
  const tab = { groupId: -1, splitViewId: -1 };
  for (const url of ['https://a/', 'file:///a', 'chrome://version/', 'chrome-extension://abc/x.html']) {
    assert.equal(M.isClearable({ ...tab, url }, {}), true, url);
    M.addToArchive(state, { url, batch: 'b' });
    assert.deepEqual([state.archive[0].url, state.archive[0].batch], [url, 'b']);
  }
  for (const url of ['data:text/html,a', 'blob:https://a/1', 'view-source:https://a/']) assert.equal(M.isClearable({ ...tab, url }, {}), false, url);
  const count = state.archive.length;
  for (const url of ['chrome://newtab/', 'about:blank', '']) {
    assert.equal(M.isClearable({ ...tab, url }, {}), true, url);
    M.addToArchive(state, { url });
  }
  assert.equal(state.archive.length, count); // 空のタブは記録しない
});

test('閉じたウィンドウの控えは期限で消え、対応付けた後に日時を残さない', () => {
  const now = 1e12;
  const day = 86_400_000;
  const pool = [{ url: 'https://new/', closedAt: now - day }, { url: 'https://old/', closedAt: now - (M.POOL_DAYS + 1) * day }];
  const left = M.freshPool(pool, now);
  assert.deepEqual(left.map((p) => p.url), ['https://new/']);
  assert.deepEqual(M.takeFromPool(M.defaultState(), left, 'https://new/'), { url: 'https://new/' });
});
