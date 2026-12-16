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
  assert.deepEqual(work.items.map((x) => x.name ?? x.title), ['メール', '資料', '資料 / 古い資料', '左', '右']);
  assert.equal(work.items[0].title, 'Inbox');
  assert.deepEqual(work.items[1].children.map((x) => x.title), ['設計', '分割A']);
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
