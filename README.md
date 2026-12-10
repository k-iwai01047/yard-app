# プレキャスト製品ストックヤード管理

ヤード図面（DXF）上で、プレキャスト製品の置き場所を登録・検索・出荷するWebアプリです。
PC・iPad・iPhone に対応しています。置き場データはサーバー（Cloudflare D1）に保存され、全端末で共有されます。

## 構成

```
public/            画面（index.html）とヤード図面（dxf/yard-map.dxf）
src/index.js       Cloudflare Worker（画面の配信と /api/*）
src/db.js          置き場データ（D1）の読み書き
src/fm.js          FileMaker Data API（製品マスタの読み取り専用）
migrations/        D1 のテーブル定義
test/              テスト
tasks/todo.md      開発計画と決定事項
```

- 製品は FileMaker の **製品UUID** で識別します（QRコードの中身）。製品番号は物件をまたいで重複しうるため、製品番号で検索したときは候補から物件を確認して選びます。
- FileMaker は読み取り専用です。置き場の登録・移動・出荷・削除は D1 に保存し、操作履歴（誰が・いつ・どこからどこへ）も残します。

## ローカルで動かす

必要なもの: Node.js 22 以上

1. 依存パッケージを入れる

   ```
   npm install
   ```

2. `.dev.vars` を作り、FileMaker の読み取り専用アカウントを書く（git には入りません）

   ```
   FM_USER=アカウント名
   FM_PASS=パスワード
   DEV_USER=dev@local
   ACCESS_TEAM_DOMAIN=
   ACCESS_AUD=
   ```

   `ACCESS_*` を空にすると Cloudflare Access のログインを省略し、`DEV_USER` の名前で動きます（ローカル専用）。

3. ローカルの D1 にテーブルを作る（初回とテーブル定義を変えたとき）

   ```
   npx wrangler d1 migrations apply yard-app-db --local
   ```

4. 起動して http://localhost:8787/ を開く

   ```
   npm run dev
   ```

   同じ Wi-Fi の iPad / iPhone から試すときは `npx wrangler dev --ip 0.0.0.0` で起動し、`http://<PCのIPアドレス>:8787/` を開きます（カメラは https でないと使えないため、QR 読取は本番環境で確認してください）。

## テスト

```
npm test
```

## 本番へ反映

```
npm run deploy
```

本番の FileMaker 資格情報は `npx wrangler secret put FM_USER` / `FM_PASS` で設定します。

## ログイン（Cloudflare Access）

本番は Cloudflare Access で保護しています。利用者はメールアドレスに届くワンタイムコードでログインします。

- 利用者の追加・削除: Cloudflare ダッシュボード → Zero Trust → Access → アプリケーション → yard-app → ポリシー（Include → Emails）
- Worker 側でも Access の JWT を検証します（`src/auth.js`）。`wrangler.jsonc` の `ACCESS_TEAM_DOMAIN` / `ACCESS_AUD` が未設定のまま公開すると、すべてのアクセスを拒否します。

## ヤード図面の差し替え

`public/dxf/yard-map.dxf` を差し替えて再デプロイします（Shift_JIS の DXF を想定）。
