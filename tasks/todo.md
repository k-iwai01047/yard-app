# データ共有化（localStorage → Cloudflare D1）実装計画

## 目的
置き場データ（マーカー・マス容量）を全端末で共有する。FileMaker は製品マスタの**読み取り専用**参照に留める。

## 前提・決定事項（2026-12-07）
- 開発リポジトリ: `k-iwai01047/yard-app`（MAEDA1971/yard-app のフォーク。upstream として参照）
- 保存先: Cloudflare D1（新規に作る自分の Cloudflare アカウント）。最終形も D1 のままで良い（FM は読み取りのみ）
- 現場は Wi-Fi／モバイル回線あり → オフライン対応なし
- 全製品が FM に登録済み（QR 貼り忘れでも製品番号で FM 検索可能）→ **製品UUIDを主キー**にする
- 既存 localStorage データは破棄（移行しない）

## 構成
```
[ブラウザ] ──同一オリジン──> [Cloudflare Worker: yard-app]
                               ├─ 静的配信: index.html, public/dxf/*
                               ├─ /api/placements, /api/capacities  → D1
                               └─ /api/product/...                  → FileMaker Data API（読み取りのみ）
```
- GitHub Pages をやめ、画面と API を同じ Worker から配信（CORS 不要・認証を一箇所にまとめられる）
- 既存 fm-proxy の**生プロキシ（オープンリレー）は廃止**し、必要な API だけ残す

## D1 スキーマ（案）
- `placements` … 今ヤードにある製品（1製品1行、product_uuid UNIQUE）
  - product_uuid, site_name, part_name(製品番号), part_type, mfg_date, seizou_line, mold_no, x, y, layer, address, updated_at, updated_by
  - 移動 = 同じ UUID の行を UPDATE（upsert）
- `placement_log` … 操作履歴（register / move / ship / delete）、誰が・いつ・どこからどこへ
- `cell_capacities` … (address, part_type) → quantity

## API（案）
| メソッド | パス | 内容 |
|---|---|---|
| GET | /api/placements | 全件取得 |
| PUT | /api/placements/:uuid | 登録・移動（upsert） |
| POST | /api/placements/:uuid/ship | 出荷（削除＋履歴） |
| DELETE | /api/placements/:uuid | 削除（誤登録の取消） |
| GET/PUT | /api/capacities | マス容量 |
| GET | /api/product/:uuid | FM から製品情報（既存） |
| GET | /api/product?no=製品番号 | FM を製品番号で検索（QR 貼り忘れ用・**新規**） |

同時編集は「後勝ち」。各操作後と、画面復帰時・一定間隔（30秒程度）で再取得して他端末の変更を反映。

## タスク

### フェーズ0: 準備（ユーザー作業あり）
- [x] Cloudflare アカウント：既存の「K-iwai@daieisng.co.jp's Account」(9781ab04…505584a) を使用。本番を社内共用アカウントに載せるかはフェーズ3までに水戸部さんに確認
- [x] FileMaker に yard-app 専用の読み取り専用アカウントを作成（ユーザー）。品質管理システム・データ側ファイル（基幹システム等）の両方に同名・同パスワードで作成済み。資格情報は `.dev.vars`（git管理外）
  - 確認結果（2026-12-08、UUID 969CBEC3-… で検証）:
    - 品質管理システム / `L001.4_製品詳細_mst製品`: UUID・製品番号で検索可。物件名称・部位名称・製品番号・型枠番号・製造ライン名称・打設完了日・ステータスを取得可。**UUID の値は返らない**（レイアウトに未配置）。打設完了予定日はレイアウトに無い
    - 基幹システム / `D1002_製品情報取得_mst製品`（既存の DataAPI 用レイアウト）: **UUID の値を取得可**、物件UUID・部位コード・製品番号等も可。物件名称・部位名称は返らない
    - 基幹システム / `mst製品`: メタ情報は見えるが find 結果の fieldData が空（使わない）
  - → 製品番号検索は「D1002 で製品番号→UUID」＋「L001.4 で UUID→名称」の2段で実装（FM 側の追加変更なし）
  - 後日: アクセス権セットのレイアウトを「すべて表示のみ」から上記2レイアウトのみに絞る
- [x] wrangler 導入・`wrangler login`（自アカウントのみ許可）、D1 `yard-app-db`（APAC, id 3e4cf7e2-…238a）作成・接続確認、`wrangler.jsonc` 作成

### フェーズ1: バックエンド（Worker + D1）✅ 2026-12-08
- [x] `wrangler.jsonc`・構成: `public/`（index.html, dxf）を静的配信、`/api/*` のみ `src/index.js` で処理
- [x] D1 マイグレーション `migrations/0001_init.sql`（placements / placement_log / cell_capacities）
- [x] placements / capacities API（`src/db.js`）。登録と移動は upsert、出荷・削除は履歴付き
- [x] FM クライアント `src/fm.js`: UUID 検索・製品番号検索（候補一覧、最大20件）、トークン使い回し＋952 時の再ログイン、検索演算子のエスケープ
- [x] 生プロキシ廃止（`fm-proxy/` 削除。新 Worker は /api の決まった口だけ）
- [x] テスト 37件（Vitest 4 + @cloudflare/vitest-plugin）。`npm test`
- [x] 実 FileMaker ＋ローカル D1 で動作確認（QR取得、製品番号検索、`*` が演算子にならない、登録→移動→出荷→削除と履歴）
- メモ: npm 10.9 の peer 解決バグ回避のため `.npmrc` に legacy-peer-deps=true

### フェーズ2: フロントエンド ✅ 2026-12-08（実機確認は未）
- [x] localStorage 読み書きを API 呼び出しに置換（起動時・30秒ごと・画面復帰時にサーバーから再取得。右上に同期状態）
- [x] マーカーの id を製品UUIDに。移動はサーバー側 upsert、出荷は「物件名×製品番号」で特定して UUID で出荷
- [x] 登録は「QR読取」または「製品番号で FM 検索 → 候補から選択」で製品を確定してから。物件名などは FM 値で読み取り専用
- [x] CSV 製品マスタ取込・QR テキスト直読みモードを廃止
- [x] 通信エラー時の表示（トースト＋「⚠ 未同期」）、製品情報に最終更新日時・更新者
- [x] README 更新、Windows 専用起動スクリプト・GitHub Pages 用ファイルを削除
- [x] ブラウザ（PC）で確認: 番地自動取得 → 製品番号検索で確定 → 登録 → 別マスへ移動 → 他端末の登録が反映 → 出荷 → 検索 → 削除、履歴、サーバー停止時の表示
- [ ] iPad / iPhone 実機: タッチ配置での登録、カメラでの QR 読取（https が必要なので本番で確認）

### フェーズ3: 認証・公開
- [ ] Cloudflare Access 導入（メールアドレス個別許可）＋ Worker 側で Cf-Access-Jwt-Assertion を検証
- [ ] 本番デプロイ、iPad / iPhone / PC で実機確認（2端末で同時に見て共有されること）

## 決定事項（旧・要確認）
1. ログイン: Cloudflare Access のワンタイムコード。利用者は iCloud 等のフリーメール → ドメインではなくメールアドレスを個別に許可リスト登録
2. 製品番号は物件をまたいで重複しうる → 製品番号検索は物件名・部位名つき候補から選ぶ。以降は UUID で識別

## レビュー
（完了後に記入）
