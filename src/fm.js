// FileMaker Data API クライアント（読み取り専用）
//
// 製品マスタの実体は 基幹システム の mst製品。取得できる項目がレイアウトごとに違うため 2 つを使い分ける:
//   - 品質管理システム / L001.4_製品詳細_mst製品 … 物件名称・部位名称などが取れる。UUID の値は返らない（検索には使える）
//   - 基幹システム / D1002_製品情報取得_mst製品 … UUID の値が取れる。物件名称・部位名称は返らない
// 詳細は tasks/todo.md の「確認結果」を参照。

export const FM_SERVER = 'https://fms.daieisng.com';
const DETAIL = { db: '品質管理システム', layout: 'L001.4_製品詳細_mst製品' };
const UUID_SOURCE = { db: '基幹システム', layout: 'D1002_製品情報取得_mst製品' };

// 製品番号検索で返す候補の上限（これを超えると物件を絞れないほど広い検索）
export const MAX_CANDIDATES = 20;

// FileMaker セッションは 15 分無操作で失効する。少し手前で取り直す
const TOKEN_TTL_MS = 10 * 60 * 1000;

const UUID_RE = /^[0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12}$/;
export const isUuid = (s) => typeof s === 'string' && UUID_RE.test(s);

export class FmError extends Error {}

// btoa() は ASCII 専用のため UTF-8 バイト列にしてから Base64 化する
function toBase64(str) {
  let binary = '';
  for (const b of new TextEncoder().encode(str)) binary += String.fromCharCode(b);
  return btoa(binary);
}

// FileMaker の検索演算子（* = ! < > など）を無効化し、文字列そのもので一致させる
export function fmExact(value) {
  return '==' + String(value).replace(/[\\=!<>≤≥…/?@#*"~.]/g, (c) => '\\' + c);
}

// isolate 内でトークンを使い回す（DB ごと）
const tokenCache = new Map();

export function createFmClient({ user, pass, fetch: fetchImpl = fetch, server = FM_SERVER }) {
  const base = (db) => `${server}/fmi/data/v1/databases/${encodeURIComponent(db)}`;
  const cacheKey = (db) => `${server}|${user}|${db}`;

  async function login(db) {
    if (!user || !pass) throw new FmError('FileMaker の資格情報（FM_USER / FM_PASS）が未設定です');
    const res = await fetchImpl(`${base(db)}/sessions`, {
      method: 'POST',
      headers: { Authorization: 'Basic ' + toBase64(`${user}:${pass}`), 'Content-Type': 'application/json' },
      body: '{}',
    });
    const j = await res.json().catch(() => ({}));
    const token = j.response?.token;
    if (j.messages?.[0]?.code !== '0' || !token) throw new FmError(`FileMaker 認証失敗 (${j.messages?.[0]?.code ?? res.status})`);
    tokenCache.set(cacheKey(db), { token, expires: Date.now() + TOKEN_TTL_MS });
    return token;
  }

  async function token(db) {
    const c = tokenCache.get(cacheKey(db));
    if (c && c.expires > Date.now()) return c.token;
    return login(db);
  }

  // _find を実行してレコード配列を返す。該当なしは []
  async function find({ db, layout }, query, limit = 100) {
    for (let attempt = 0; attempt < 2; attempt++) {
      const t = await token(db);
      const res = await fetchImpl(`${base(db)}/layouts/${encodeURIComponent(layout)}/_find`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${t}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ query, limit }),
      });
      const j = await res.json().catch(() => ({}));
      const code = j.messages?.[0]?.code;
      if (code === '0') {
        tokenCache.set(cacheKey(db), { token: t, expires: Date.now() + TOKEN_TTL_MS });
        return j.response?.data ?? [];
      }
      if (code === '401') return [];               // 該当レコードなし
      if (code === '952' && attempt === 0) {         // トークン失効 → 取り直して 1 回だけ再試行
        tokenCache.delete(cacheKey(db));
        continue;
      }
      throw new FmError(`FileMaker 検索エラー (${code ?? res.status})`);
    }
    throw new FmError('FileMaker 検索エラー（再試行失敗）');
  }

  const toProduct = (uuid, fd) => ({
    uuid,
    物件名称: fd['物件名称'] || '',
    部位名称: fd['部位名称'] || '',
    製品番号: fd['製品番号'] || '',
    型枠番号: fd['型枠番号'] || '',
    製造ライン名称: fd['製造ライン名称'] || '',
    打設完了日: fd['打設完了日'] || '',
    ステータス: fd['ステータス'] || '',
  });

  return {
    // UUID → 製品情報。見つからなければ null
    async productByUuid(uuid) {
      const u = uuid.toUpperCase();
      const rows = await find(DETAIL, [{ UUID: fmExact(u) }], 1);
      return rows[0] ? toProduct(u, rows[0].fieldData) : null;
    },

    // 製品番号 → 候補一覧（物件をまたいで重複しうる）。{ products, truncated }
    async productsByNumber(partNo) {
      const rows = await find(UUID_SOURCE, [{ 製品番号: fmExact(partNo) }], MAX_CANDIDATES + 1);
      const uuids = rows.map((r) => String(r.fieldData?.UUID || '').toUpperCase()).filter(isUuid);
      const truncated = uuids.length > MAX_CANDIDATES;
      const details = await Promise.all(uuids.slice(0, MAX_CANDIDATES).map((u) => this.productByUuid(u)));
      const products = details.filter(Boolean).sort((a, b) => a.物件名称.localeCompare(b.物件名称, 'ja'));
      return { products, truncated };
    },
  };
}

// テスト用
export function _clearTokenCache() {
  tokenCache.clear();
}
