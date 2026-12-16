# Arc / Dia のタブバーの特徴と Dilike での対応

調査日: 2026-12-16。Arc の挙動は主に 2023 年の記事・リリースノート、Dia は公式の変更履歴に基づく。
Dia の古い項目の一部は変更履歴の要約から拾ったもので、原文までは確認していない。

## 特徴の核

1. **タブを寿命で分ける。** ずっと使うもの(お気に入り・固定)と、今日だけのものを上下に分ける。
2. **閉じることと消すことが別。** 固定タブは閉じても一覧に残り、次に押すと登録した URL で開く。
3. **放っておけば片付く。** 使っていないタブは自動でアーカイブされ、後から探して戻せる。
4. **文脈ごとに切り替える。** スペース(Dia ではプロファイル)ごとに色・固定タブ・今日のタブが変わる。

## 対応表

| 特徴 | Arc | Dia | Dilike |
|---|---|---|---|
| 縦型サイドバー | ○ | ○(上部と切替) | ○ サイドパネル |
| お気に入り(アイコンのタイル) | ○ 最大 12、全スペース共通 | ○ | ○ 最大 12、全スペース共通 |
| 固定タブ、閉じても残る | ○ | ○ | ○ |
| 固定した URL に戻る / 更新する | ○ | ○ | ○ |
| フォルダ | ○ 入れ子可 | グループで代替(8 階層) | △ 1 階層のみ |
| 今日のタブ、新しい順 | ○ | ○ 設定で選択 | ○ 設定で選択 |
| クリアボタン | ○ | ○ | ○ 元に戻せる |
| 自動アーカイブ | ○ 12 時間〜30 日 | ○ | ○ 12 時間〜30 日 / しない |
| スペースとテーマカラー | ○ | プロファイルで代替 | ○ 横スワイプでも切替、動きに追従するアニメーション付き |
| タブグループ(色・名前・折りたたみ) | − | ○ | ○ Chrome のグループと連動 |
| 分割表示 | ○ 最大 4 | ○ | △ 2 つまで(Chrome の制約) |
| コマンドバー | ○ ⌘T | ○ | △ パネル上部の検索欄 |
| URL のコピー | ○ ⌘⇧C | 未確認 | △ 初回にキーの設定が必要 |
| 閉じても同じスペースに残る(⌘W) | 未確認 | 未確認 | ○ |
| タブの改名 | ○ | ○ | ○ |
| 直前のタブへ戻る | ○ ⌃Tab | ○ | ○ ⌥Q |

## Chrome 拡張機能では実現できないこと

- **標準のタブバーを隠す。** 該当する API が見当たらない。
- **パネルを自動で開く、左側に置く。** 開くにはユーザー操作が必要で、左右は Chrome の設定でのみ変えられる。初期値は右なので、左に置く方法をパネル内で案内する。
- **⌘T や ⌘S の置き換え。** Dilike では代わりに ⌥ 系のキーを割り当てた。
- **スペースごとのログイン分離。** Cookie は Chrome のプロファイル単位のため、スペースは見た目と整理だけの区切りになる。

## Arc からの取り込み

`StorableSidebar.json` を読み、今あるデータに追加する。2 回取り込んでも重複しない。

| Arc | Dilike |
|---|---|
| お気に入り | お気に入り。12 件を超えた分は固定タブ |
| スペースの名前・色・アイコン | 名前と絵文字はそのまま。色は近い 8 色、記号アイコンは近い絵文字 |
| 入れ子のフォルダ | 1 階層にならし、「親 / 子」という名前にする |
| 分割表示 | 個別の固定タブ |
| GitHub などのライブフォルダ | 取り込み時点のリンク。以後は更新されない |
| 固定していないタブ | アーカイブ(上限 300 件まで) |
| `arc://` などの内部ページ | 取り込まない |

## 今回は見送ったもの

Peek(リンクの一時プレビュー)、AI によるグループ命名、GitHub などのライブ項目、ホバープレビュー、入れ子のフォルダ。

## 出典

- Arc: [2023 年リリースノート](https://resources.arc.net/hc/en-us/articles/20498377604887-Arc-for-macOS-2023-Release-Notes)、[TidBITS](https://tidbits.com/2023/05/01/arc-will-change-the-way-you-work-on-the-web/)、[Zapier](https://www.zapier.com/blog/arc-browser-review)
- Dia: [変更履歴](https://www.diabrowser.com/changelog)、[1.4.0](https://www.diabrowser.com/changelog/1-4-0)、[1.16.0](https://www.diabrowser.com/changelog/1-16-0)
- Chrome: [Split View API](https://developer.chrome.com/blog/split-view-api-extensions)、[sidePanel](https://developer.chrome.com/docs/extensions/reference/api/sidePanel)、[tabs](https://developer.chrome.com/docs/extensions/reference/api/tabs)、[tabGroups](https://developer.chrome.com/docs/extensions/reference/api/tabGroups)
