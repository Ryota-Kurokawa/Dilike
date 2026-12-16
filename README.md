# Dilike

Arc / Dia 風のタブサイドバーを Chrome のサイドパネルで使うための拡張機能。
特徴の整理と対応状況は [docs/FEATURES.md](docs/FEATURES.md) を参照。

## 導入

1. `chrome://extensions` を開き、「デベロッパー モード」をオンにする
2. 「パッケージ化されていない拡張機能を読み込む」で `extension/` フォルダを選ぶ
3. ツールバーの Dilike アイコン、または Alt+S で開く

Chrome 121 以降で動作する。分割表示だけは 155 以降が必要。

## Arc から取り込む

設定の「Arc のデータ」→「取り込む…」から、次のファイルを選ぶ。macOS ではファイル選択画面で Cmd+Shift+G を押すとパスを貼り付けられる。

```
~/Library/Application Support/Arc/StorableSidebar.json
```

ファイルはブラウザ内で読むだけで、外部へは送らない。Arc は 2026-12-22 に終了するため、このファイルは早めに別の場所へコピーしておくとよい。

## ショートカット

| キー | 動作 |
|---|---|
| Alt+S | パネルを開閉 |
| Alt+D | 現在のタブを固定 / 固定解除 |
| Alt+E | 次のスペース |
| Alt+Q | 直前に使ったタブ |
| Cmd/Ctrl+K | 検索欄へ移動(パネルにフォーカスがあるとき) |

変更は `chrome://extensions/shortcuts` から。

## 知っておくこと

- **自動アーカイブは初期設定で 12 時間。** 使っていない「今日」のタブは閉じられ、アーカイブに移る(最大 300 件)。入力途中のフォームなどは戻らない。設定で無効にできる。
- データはすべてブラウザ内に保存し、外部へは送らない。シークレットウィンドウでは動かない。

## 開発

ビルド不要、依存パッケージなし。

- `extension/lib/model.js`: Chrome に依存しないデータ操作
- `extension/lib/arc.js`: Arc のデータの変換
- `extension/background.js`: 状態の変更を一手に引き受ける Service Worker
- `extension/panel.*`: 表示と操作

テストは `npm test`。
