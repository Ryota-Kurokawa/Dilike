import test from 'node:test';
import assert from 'node:assert/strict';
import * as M from '../extension/lib/model.js';
import { createBackup, readBackup } from '../extension/lib/backup.js';

const link = (id, url = `https://${id}.example/`) => ({ type: 'link', id, url, title: id });
const roundTrip = (state) => readBackup(JSON.parse(JSON.stringify(createBackup(state))));
const wrap = (state) => ({ app: 'dilike', format: 1, state });

test('書き出して読み込むと、元のデータに戻る', () => {
  const state = M.defaultState();
  state.favorites = [{ ...link('a'), name: '別名' }];
  state.spaces[0].items = [link('b'), { type: 'folder', id: 'f', name: '資料', collapsed: true, children: [link('c')] }];
  state.spaces.push({ ...M.createSpace({ name: '仕事', icon: '💼', color: 'teal' }), arcId: 'W' });
  state.archive = [{ id: 'z', url: 'https://z.example/', title: 'z', spaceId: state.spaces[0].id, archivedAt: 5 }];
  state.settings = { archiveAfterMinutes: 0, newestFirst: false, textSize: 18 };
  assert.deepEqual(roundTrip(state), state);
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
