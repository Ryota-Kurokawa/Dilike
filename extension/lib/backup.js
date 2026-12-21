// データの書き出しと読み込み。読み込むファイルは手で編集されている可能性があるため、
// 既知の項目だけを検査しながら組み立て直す。
import { uid, defaultState, COLORS, MAX_FAVORITES, MAX_ARCHIVE, MAX_FOLDER_DEPTH, ARCHIVE_MINUTES, clampTextSize, canOpen } from './model.js';

const APP = 'dilike';
const FORMAT = 1;

export const createBackup = (state, now = new Date()) => ({ app: APP, format: FORMAT, exportedAt: now.toISOString(), state });

const text = (value, max) => (typeof value === 'string' ? value.slice(0, max) : '');
const list = (value) => (Array.isArray(value) ? value.filter((x) => x && typeof x === 'object') : []);
const isDate = (value) => Number.isFinite(value) && Math.abs(value) <= 8.64e15; // Date で表せる範囲

const flat = (items) => list(items).flatMap((x) => (x.type === 'folder' ? flat(x.children) : [x]));
const countItems = (state) => [...list(state.favorites), ...list(state.spaces).flatMap((s) => flat(s.items))].length;
/** 開けない URL などのために、読み込みで省いたお気に入りと固定タブの件数 */
export const countSkipped = (json, next) => countItems(json.state) - countItems(next);

export function readBackup(json) {
  if (json?.app !== APP || !json.state) throw new Error('Dilike のバックアップではないようです');
  if (!(json.format <= FORMAT)) throw new Error('新しい版の Dilike で作られたバックアップです。Dilike を更新してください');

  const used = new Set();
  const id = (value) => {
    const ok = typeof value === 'string' && value && value.length <= 64 && !used.has(value) ? value : uid();
    used.add(ok);
    return ok;
  };
  const links = (source) =>
    list(source).filter((x) => canOpen(x.url)).map((x) => {
      const link = { type: 'link', id: id(x.id), url: x.url, title: text(x.title, 500) || x.url };
      if (text(x.name, 500)) link.name = text(x.name, 500);
      return link;
    });

  /** depth は外側にあるフォルダの数。作れる階層より深いフォルダは、中身だけを残す */
  const pinned = (source, depth = 0) =>
    list(source).flatMap((x) => {
      if (x.type !== 'folder') return links([x]);
      if (depth >= MAX_FOLDER_DEPTH) return pinned(x.children, depth + 1);
      const folderId = id(x.id);
      return [{ type: 'folder', id: folderId, name: text(x.name, 500) || '名前のないフォルダ', collapsed: Boolean(x.collapsed), children: pinned(x.children, depth + 1) }];
    });

  const { state } = json;
  const spaces = list(state.spaces).map((s) => {
    const space = {
      id: id(s.id),
      name: text(s.name, 100) || '名前のないスペース',
      icon: text(s.icon, 16) || '✨',
      color: COLORS.includes(s.color) ? s.color : 'blue',
      items: pinned(s.items),
    };
    if (typeof s.arcId === 'string') space.arcId = s.arcId; // Arc から再び取り込んだときの重複を防ぐ
    return space;
  });
  if (!spaces.length) throw new Error('バックアップにスペースが入っていません');

  const favorites = links(state.favorites);
  spaces[0].items.unshift(...favorites.splice(MAX_FAVORITES));

  const settings = defaultState().settings;
  const given = state.settings ?? {};
  if (ARCHIVE_MINUTES.includes(given.archiveAfterMinutes)) settings.archiveAfterMinutes = given.archiveAfterMinutes;
  if (typeof given.newestFirst === 'boolean') settings.newestFirst = given.newestFirst;
  settings.textSize = clampTextSize(given.textSize);

  return {
    version: 1,
    favorites,
    spaces,
    archive: list(state.archive).filter((a) => canOpen(a.url)).slice(0, MAX_ARCHIVE).map((a) => ({
      id: id(a.id), url: a.url, title: text(a.title, 500) || a.url, spaceId: text(a.spaceId, 64),
      archivedAt: isDate(a.archivedAt) ? a.archivedAt : Date.now(),
    })),
    settings,
  };
}
