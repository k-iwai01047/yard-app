// 利用者の認証（Cloudflare Access）
//
// 本番: Cloudflare Access がログイン済みの利用者に付ける JWT（Cf-Access-Jwt-Assertion）を検証し、メールアドレスを取り出す。
//       ACCESS_TEAM_DOMAIN（例: https://xxxx.cloudflareaccess.com）と ACCESS_AUD（アプリの Audience タグ）が必要。
// ローカル: 上記が未設定で DEV_USER（.dev.vars）があれば、その名前で通す。
// どちらも無ければ拒否する（設定漏れのまま公開しても開かない＝フェイルクローズ）。

export class AuthError extends Error {
  constructor(message, status = 401) {
    super(message);
    this.status = status;
  }
}

const JWKS_TTL_MS = 60 * 60 * 1000;
const jwksCache = new Map(); // teamDomain → { keys: Map<kid, CryptoKey>, expires }

function b64urlToBytes(s) {
  const b64 = s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4);
  return Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
}
const b64urlToJson = (s) => JSON.parse(new TextDecoder().decode(b64urlToBytes(s)));

async function loadKeys(teamDomain, fetchImpl, force = false) {
  const c = jwksCache.get(teamDomain);
  if (!force && c && c.expires > Date.now()) return c.keys;
  const res = await fetchImpl(`${teamDomain}/cdn-cgi/access/certs`);
  if (!res.ok) throw new AuthError('認証サーバーの公開鍵を取得できません', 503);
  const { keys = [] } = await res.json();
  const map = new Map();
  for (const jwk of keys) {
    if (jwk.kty !== 'RSA' || !jwk.kid) continue;
    map.set(jwk.kid, await crypto.subtle.importKey('jwk', jwk, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']));
  }
  jwksCache.set(teamDomain, { keys: map, expires: Date.now() + JWKS_TTL_MS });
  return map;
}

export async function verifyAccessJwt(token, { teamDomain, aud, fetch: fetchImpl = fetch, now = Date.now() }) {
  const parts = (token || '').split('.');
  if (parts.length !== 3) throw new AuthError('ログインが必要です');
  let header, payload;
  try {
    header = b64urlToJson(parts[0]);
    payload = b64urlToJson(parts[1]);
  } catch {
    throw new AuthError('ログイン情報が不正です');
  }
  if (header.alg !== 'RS256') throw new AuthError('ログイン情報が不正です');

  let keys = await loadKeys(teamDomain, fetchImpl);
  if (!keys.has(header.kid)) keys = await loadKeys(teamDomain, fetchImpl, true); // 鍵の更新に追従
  const key = keys.get(header.kid);
  if (!key) throw new AuthError('ログイン情報が不正です');

  const ok = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, b64urlToBytes(parts[2]), new TextEncoder().encode(`${parts[0]}.${parts[1]}`));
  if (!ok) throw new AuthError('ログイン情報が不正です');

  const sec = Math.floor(now / 1000);
  const auds = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
  if (!auds.includes(aud)) throw new AuthError('このアプリのログインではありません');
  if (payload.iss !== teamDomain) throw new AuthError('ログイン情報が不正です');
  if (typeof payload.exp !== 'number' || payload.exp < sec - 60) throw new AuthError('ログインの有効期限が切れています');
  if (typeof payload.nbf === 'number' && payload.nbf > sec + 60) throw new AuthError('ログイン情報が不正です');
  if (!payload.email) throw new AuthError('メールアドレスが取得できません');
  return payload.email;
}

// リクエストの利用者（メールアドレス）を返す。認証できなければ AuthError
export async function authenticate(request, env, fetchImpl = fetch) {
  const teamDomain = (env.ACCESS_TEAM_DOMAIN || '').replace(/\/+$/, '');
  if (teamDomain && env.ACCESS_AUD) {
    const token = request.headers.get('Cf-Access-Jwt-Assertion')
      || /(?:^|;\s*)CF_Authorization=([^;]+)/.exec(request.headers.get('Cookie') || '')?.[1];
    return verifyAccessJwt(token, { teamDomain, aud: env.ACCESS_AUD, fetch: fetchImpl });
  }
  if (env.DEV_USER) return env.DEV_USER;
  throw new AuthError('認証が設定されていません', 503);
}

export function _clearJwksCache() {
  jwksCache.clear();
}
