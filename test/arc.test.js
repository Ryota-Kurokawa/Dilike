import test from 'node:test';
import assert from 'node:assert/strict';
import * as M from '../extension/lib/model.js';
import { parseArc, planImport, applyImport, nearestColor, countLinks } from '../extension/lib/arc.js';
import fixture from './fixtures/arc-sidebar.json' with { type: 'json' };

const tab = (id, url, title = null, savedTitle = id) => ({ id, title, childrenIds: [], data: { tab: { savedURL: url, savedTitle } } });

test('スペース・フォルダ・名前・分割表示を変換する', () => {
  const { spaces, favorites, skipped } = parseArc(fixture);
  assert.deepEqual(spaces.map((s) => [s.name, s.icon, s.color]), [['仕事', '💼', 'blue'], ['私用', '⭐', 'rose']]);
  const [work] = spaces;
  assert.deepEqual(work.items.map((x) => x.name ?? x.title), ['メール', '資料', '左', '右']);
  assert.equal(work.items[0].title, 'Inbox');
  // フォルダの入れ子は、そのままの形で残す
  assert.deepEqual(work.items[1].children.map((x) => x.name ?? x.title), ['設計', '古い資料', '分割A']);
  assert.deepEqual(work.items[1].children[1].children.map((x) => x.title), ['旧版']);
  assert.deepEqual(work.today.map((x) => x.title), ['一時']);
  assert.deepEqual(favorites.map((x) => x.url), ['https://cal.example/']);
  assert.equal(skipped, 1);
  assert.equal(countLinks(work.items), 6);
});

test('newContainerIDs だけの形式と、辞書形式の items も読める', () => {
  const json = { sidebar: { containers: [{ global: {} }, {
    topAppsContainerIDs: [],
    spaces: ['s', { id: 's', title: 'S', newContainerIDs: [{ pinned: {} }, 'p', { unpinned: {} }, 'u'] }],
    items: { p: { id: 'p', childrenIds: ['a', 'missing'], data: { itemContainer: {} } }, a: tab('a', 'https://a.example/') },
  }] } };
  assert.deepEqual(parseArc(json).spaces[0].items.map((x) => x.url), ['https://a.example/']);
});

test('作れる階層より深いフォルダは、中のタブだけを残す', () => {
  const list = (id, title, children) => ({ id, title, childrenIds: children, data: { list: {} } });
  const json = { sidebar: { containers: [{ global: {} }, {
    topAppsContainerIDs: [],
    spaces: [{ id: 's', title: 'S', containerIDs: ['pinned', 'p', 'unpinned', 'u'] }],
    items: [
      { id: 'p', childrenIds: ['f1'], data: { itemContainer: {} } },
      list('f1', '1', ['f2']), list('f2', '2', ['f3']), list('f3', '3', ['f4', 'c']), list('f4', '4', ['d']),
      tab('c', 'https://c.example/'), tab('d', 'https://d.example/'),
    ],
  }] } };
  const [f1] = parseArc(json).spaces[0].items;
  const f3 = f1.children[0].children[0];
  assert.equal(f3.name, '3');
  assert.deepEqual(f3.children.map((x) => [x.type, x.url]), [['link', 'https://d.example/'], ['link', 'https://c.example/']]);
});

test('関係のない JSON は断る', () => {
  for (const bad of [null, {}, [], { sidebar: { containers: [{ global: {} }] } }]) assert.throws(() => parseArc(bad), /Arc/);
});

test('追加だけを行い、2 回取り込んでも重複しない', () => {
  const state = M.defaultState();
  const home = structuredClone(state.spaces[0]);
  const first = applyImport(state, parseArc(fixture));
  assert.deepEqual(state.spaces[0], home);
  assert.equal(state.spaces[1].id, first);
  assert.equal(state.archive[0].spaceId, first);
  const before = structuredClone(state);
  assert.equal(applyImport(state, parseArc(fixture)), null);
  assert.deepEqual(state, before);
  assert.equal(planImport(state, parseArc(fixture)).alreadyImported, 2);
});

test('お気に入りの上限を超えた分は固定タブに回し、失わない', () => {
  const state = M.defaultState();
  state.favorites = Array.from({ length: M.MAX_FAVORITES }, (_, i) => ({ type: 'link', id: `f${i}`, url: `https://f${i}.example/` }));
  applyImport(state, parseArc(fixture));
  assert.equal(state.favorites.length, M.MAX_FAVORITES);
  assert.equal(state.spaces[1].items[0].url, 'https://cal.example/');
  const before = structuredClone(state);
  applyImport(state, parseArc(fixture));
  assert.deepEqual(state, before);
});

test('テーマ色の割り当て', () => {
  const c = (red, green, blue) => nearestColor({ red, green, blue });
  assert.deepEqual([c(0.5, 0.5, 0.52), c(0, 0, 0), c(1, 0.1, 0.1), c(0.1, 0.8, 0.3), c(0.5, 0.35, 0.95)],
    ['slate', 'slate', 'orange', 'green', 'violet']);
  assert.equal(nearestColor(undefined), 'blue');
});
