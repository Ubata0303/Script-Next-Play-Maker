# 🏈 Scout Workflow

Hudl のスカウティングデータ（`.xlsx`）、Football Designer 図面（`.fbd`）、図面 PDF（`.pdf`）を取り込み、分析・Walkthrough用スクリプト・練習用スクリプトを一元管理するチーム向け Web アプリです。

## 主な機能
1. **1. インポート**: Excel / FBD / 図面 PDF の取り込み（Firebase へ自動保存・対戦校ごとに切替可能）
2. **2. ライブレポート**: Game / Down / Distance / Personnel / 系統別の傾向分析
3. **3. Walkthrough用スクリプト**: おまかせ自動生成 ＆ ブロック指定生成（パターン共有・書式付き `.xlsx` 出力・`.fbd` 抽出・PDF 図面表示）
4. **4. 練習用スクリプト**: 手動ビルダー・Depth 配分・過去回数集計・日付付き履歴保存・`.fbd` 抽出・PDF 図面表示

## データ保存＆削除ルール
- **☁️ クラウド（Firebase）に保存 → チーム全員で共有**
  - Excel / FBD / PDF（対戦校ごと）
  - 3. Walkthrough用（ブロック指定）の保存パターン（チーム全体共通）
  - 4. 練習用スクリプトの保存済み履歴 ＆ 過去回数（対戦校ごと）
- **削除の影響範囲**
  - インポート画面の赤 `クリア`: 押したファイルだけ削除（履歴・パターンは残る）
  - 右上の対戦校 `🗑` ボタン: その対戦校のファイルと履歴を削除（パターンは残る）

## GitHub Pages で公開する場合
1. このフォルダの中身（`index.html`, `xlsx.full.min.js`, `.gitignore`, `README.md`）を GitHub リポジトリにアップロード
2. リポジトリの **Settings → Pages → Branch: `main` / `/ (root)` → Save**
3. 発行された URL をチームメンバーに共有し、メール＆パスワードでログインして利用します
