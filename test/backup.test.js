import test from 'node:test';
import assert from 'node:assert/strict';
import * as M from '../extension/lib/model.js';
import { createBackup, readBackup, countSkipped } from '../extension/lib/backup.js';

const link = (id, url = `https://${id}.example/`) => ({ type: 'link', id, url, title: id });
const roundTrip = (state) => readBackup(JSON.parse(JSON.stringify(createBackup(state))));
const wrap = (state) => ({ app: 'dilike', format: 1, state });

test('書き出して読み込むと、元のデータに戻る', () => {
  const state = M.defaultState();
  state.favorites = [{ ...link('a'), name: '別名' }];
  state.spaces[0].items = [link('b'), { type: 'folder', id: 'f', name: '資料', collapsed: true, children: [link('c'), { type: 'folder', id: 'g', name: '古い', collapsed: false, children: [link('d')] }] }];
  state.spaces.push({ ...M.createSpace({ name: '仕事', icon: '💼', color: 'teal' }), arcId: 'W' });
  state.archive = [{ id: 'z', url: 'https://z.example/', title: 'z', spaceId: state.spaces[0].id, archivedAt: 5 }];
  state.settings = { archiveAfterMinutes: 0, newestFirst: false, textSize: 18 };
  assert.deepEqual(roundTrip(state), state);
});

test('作れる階層より深いフォルダは、中身だけを残す', () => {
  const nest = (n) => ({ type: 'folder', id: `f${n}`, name: `${n}`, children: n === 5 ? [link('x')] : [nest(n + 1), link(`l${n}`)] });
  const state = readBackup(wrap({ spaces: [{ id: 's', items: [nest(1)] }] }));
  const f3 = state.spaces[0].items[0].children[0].children[0];
  assert.equal(f3.id, 'f3');
  assert.deepEqual(f3.children.map((x) => x.id), ['x', 'l4', 'l3']);
  assert.equal(countSkipped(wrap({ spaces: [{ items: [nest(1)] }] }), state), 0);
});

test('別のファイルや、新しい版のファイルは断る', () => {
  for (const bad of [null, [], {}, { app: 'other', state: {} }, { app: 'dilike', format: 1 }]) assert.throws(() => readBackup(bad), /バックアップ/);
  assert.throws(() => readBackup({ app: 'dilike', format: 2, state: M.defaultState() }), /更新/);
  assert.throws(() => readBackup(wrap({ spaces: [] })), /スペース/);
});

test('壊れた値や危険な URL を取り除く', () => {
  const state = readBackup(wrap({
    favorites: [link('x', 'javascript:alert(1)'), link('x', 'data:text/html,a'), null, link('ok')],
    spaces: [{ id: 's', color: 'nope', items: [link('same'), link('same'), { type: 'folder', children: 'bad' }] }],
    settings: { archiveAfterMinutes: 1, textSize: 999, extra: true },
  }));
  assert.deepEqual(state.favorites.map((x) => x.id), ['ok']);
  const [space] = state.spaces;
  assert.equal(space.color, 'blue');
  assert.notEqual(space.items[0].id, space.items[1].id);
  assert.deepEqual(space.items[2].children, []);
  assert.deepEqual(state.settings, { archiveAfterMinutes: 720, newestFirst: true, textSize: M.TEXT_SIZE.max });
  assert.deepEqual(state.archive, []);
});

test('お気に入りが上限を超えていても失わない', () => {
  const favorites = Array.from({ length: M.MAX_FAVORITES + 2 }, (_, i) => link(`f${i}`));
  const state = readBackup(wrap({ favorites, spaces: [{ items: [link('p')] }] }));
  assert.equal(state.favorites.length, M.MAX_FAVORITES);
  assert.deepEqual(state.spaces[0].items.map((x) => x.id), ['f12', 'f13', 'p']);
});

test('日付として扱えない日時は今の時刻にする', () => {
  const archive = [1e20, -1e20, 'x', null, 5].map((archivedAt) => ({ url: 'https://a/', archivedAt }));
  const state = readBackup(wrap({ spaces: [{}], archive }));
  for (const a of state.archive) assert.ok(!Number.isNaN(new Date(a.archivedAt).getTime()));
  assert.equal(state.archive[4].archivedAt, 5);
});

test('省いた固定タブの件数を数える。上限を超えて移した分は含めない', () => {
  const favorites = Array.from({ length: M.MAX_FAVORITES + 2 }, (_, i) => link(`f${i}`));
  const items = [link('a', 'data:text/html,a'), { type: 'folder', children: [link('b', 'view-source:https://b/'), link('c')] }];
  const json = wrap({ favorites, spaces: [{ items }] });
  assert.equal(countSkipped(json, readBackup(json)), 2);
});
