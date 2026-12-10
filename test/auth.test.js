import { env } from 'cloudflare:test';
import { describe, it, expect, beforeAll, beforeEach } from 'vitest';
import { verifyAccessJwt, authenticate, AuthError, _clearJwksCache } from '../src/auth.js';
import worker from '../src/index.js';

const TEAM = 'https://daiei-test.cloudflareaccess.com';
const AUD = 'aud-yard-app-123';

const b64url = (bytes) => btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const b64urlJson = (o) => b64url(new TextEncoder().encode(JSON.stringify(o)));

let goodKey, otherKey, jwks;
const now = () => Math.floor(Date.now() / 1000);

async function genKey(kid) {
  const pair = await crypto.subtle.generateKey(
    { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['sign', 'verify']);
  const pub = await crypto.subtle.exportKey('jwk', pair.publicKey);
  return { kid, privateKey: pair.privateKey, jwk: { ...pub, kid, alg: 'RS256', use: 'sig' } };
}

async function sign(payload, { key = goodKey, kid = key.kid, alg = 'RS256' } = {}) {
  const head = b64urlJson({ alg, kid, typ: 'JWT' });
  const body = b64urlJson(payload);
  const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key.privateKey, new TextEncoder().encode(`${head}.${body}`));
  return `${head}.${body}.${b64url(sig)}`;
}

const claims = (over = {}) => ({ aud: [AUD], iss: TEAM, email: 'genba@icloud.com', iat: now(), exp: now() + 3600, ...over });

let certFetches;
const fakeFetch = async (url) => {
  certFetches++;
  expect(url).toBe(`${TEAM}/cdn-cgi/access/certs`);
  return new Response(JSON.stringify({ keys: jwks }));
};
const verify = (token) => verifyAccessJwt(token, { teamDomain: TEAM, aud: AUD, fetch: fakeFetch });

beforeAll(async () => {
  goodKey = await genKey('k1');
  otherKey = await genKey('k2');
});
beforeEach(() => {
  _clearJwksCache();
  jwks = [goodKey.jwk];
  certFetches = 0;
});

describe('verifyAccessJwt', () => {
  it('正しい JWT ならメールアドレスを返し、公開鍵はキャッシュする', async () => {
    expect(await verify(await sign(claims()))).toBe('genba@icloud.com');
    expect(await verify(await sign(claims({ aud: AUD })))).toBe('genba@icloud.com'); // aud が文字列でも可
    expect(certFetches).toBe(1);
  });

  it.each([
    ['別アプリの aud', () => sign(claims({ aud: ['other-app'] }))],
    ['別チームの iss', () => sign(claims({ iss: 'https://evil.cloudflareaccess.com' }))],
    ['期限切れ', () => sign(claims({ exp: now() - 3600 }))],
    ['未来の nbf', () => sign(claims({ nbf: now() + 3600 }))],
    ['メールなし', () => sign(claims({ email: undefined }))],
    ['別の鍵で署名（kid は正しい鍵を名乗る）', () => sign(claims(), { key: otherKey, kid: 'k1' })],
    ['alg=none', async () => (await sign(claims())).replace(/^[^.]+/, b64urlJson({ alg: 'none', kid: 'k1' }))],
    ['中身の改ざん', async () => { const [h, , s] = (await sign(claims())).split('.'); return `${h}.${b64urlJson(claims({ email: 'boss@daieisng.co.jp' }))}.${s}`; }],
    ['空', async () => ''],
    ['形式違い', async () => 'abc.def'],
  ])('拒否: %s', async (_, make) => {
    await expect(verify(await make())).rejects.toBeInstanceOf(AuthError);
  });

  it('知らない kid なら公開鍵を取り直す（鍵の更新に追従）', async () => {
    await verify(await sign(claims()));
    jwks = [goodKey.jwk, otherKey.jwk];
    expect(await verify(await sign(claims({ email: 'b@icloud.com' }), { key: otherKey }))).toBe('b@icloud.com');
    expect(certFetches).toBe(2);
  });
});

describe('authenticate', () => {
  const req = (headers = {}) => new Request('https://yard.test/', { headers });
  const accessEnv = { ACCESS_TEAM_DOMAIN: TEAM + '/', ACCESS_AUD: AUD };

  it('ヘッダーまたは CF_Authorization クッキーの JWT を検証する', async () => {
    const t = await sign(claims());
    expect(await authenticate(req({ 'Cf-Access-Jwt-Assertion': t }), accessEnv, fakeFetch)).toBe('genba@icloud.com');
    expect(await authenticate(req({ Cookie: `a=1; CF_Authorization=${t}` }), accessEnv, fakeFetch)).toBe('genba@icloud.com');
  });

  it('Access 設定があるときは DEV_USER があっても JWT 必須', async () => {
    await expect(authenticate(req(), { ...accessEnv, DEV_USER: 'dev@local' }, fakeFetch)).rejects.toMatchObject({ status: 401 });
  });

  it('Access 設定がなければ DEV_USER（ローカル開発）', async () => {
    expect(await authenticate(req(), { DEV_USER: 'dev@local' })).toBe('dev@local');
  });

  it('どちらも無ければ 503（設定漏れで公開しても開かない）', async () => {
    await expect(authenticate(req(), {})).rejects.toMatchObject({ status: 503 });
  });
});

describe('Worker 全体の入口', () => {
  const prodEnv = () => ({ ...env, DEV_USER: undefined });

  it('認証が未設定なら画面も図面も API も返さない', async () => {
    for (const path of ['/', '/index.html', '/dxf/yard-map.dxf', '/api/placements']) {
      const res = await worker.fetch(new Request(`https://yard.test${path}`), prodEnv());
      expect(res.status, path).toBe(503);
    }
  });

  it('Access 設定済みで JWT が無ければ 401', async () => {
    for (const path of ['/', '/api/placements']) {
      const res = await worker.fetch(new Request(`https://yard.test${path}`), { ...prodEnv(), ACCESS_TEAM_DOMAIN: TEAM, ACCESS_AUD: AUD });
      expect(res.status, path).toBe(401);
    }
  });
});
