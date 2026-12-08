import { describe, it, expect, beforeEach } from 'vitest';
import { createFmClient, fmExact, _clearTokenCache, FmError, MAX_CANDIDATES } from '../src/fm.js';

const U1 = '969CBEC3-A1D8-AF4A-97F3-039A5CE71125';
const U2 = 'C289996B-3624-0000-0000-000000000002';

// FileMaker Data API の偽物。calls に呼び出しを記録する
function fakeFm(handlers) {
  const calls = [];
  const fetch = async (url, init) => {
    const u = decodeURIComponent(url);
    const body = init.body ? JSON.parse(init.body) : null;
    calls.push({ url: u, method: init.method, body, auth: init.headers.Authorization });
    const reply = (code, response = {}) => new Response(JSON.stringify({ messages: [{ code: String(code) }], response }));
    if (u.endsWith('/sessions')) return handlers.login ? handlers.login(calls, reply) : reply(0, { token: 'T' + calls.length });
    return handlers.find(u, body, reply, calls);
  };
  return { fetch, calls };
}

beforeEach(() => _clearTokenCache());

describe('fmExact', () => {
  it('完全一致にし、検索演算子をエスケープする', () => {
    expect(fmExact('4B-7')).toBe('==4B-7');
    expect(fmExact('*')).toBe('==\\*');
    expect(fmExact('A=B"C')).toBe('==A\\=B\\"C');
  });
});

describe('productByUuid', () => {
  it('品質管理システムの L001.4 を UUID で検索し、項目を詰め替える', async () => {
    const { fetch, calls } = fakeFm({
      find: (u, body, reply) => reply(0, { data: [{ fieldData: { 物件名称: '有明', 部位名称: '内梁', 製品番号: '4B-7', 型枠番号: 'No.10', 製造ライン名称: '１ライン', 打設完了日: '', ステータス: '補修完了', 余計: 'x' } }] }),
    });
    const fm = createFmClient({ user: 'u', pass: 'p', fetch });
    const p = await fm.productByUuid(U1.toLowerCase());
    expect(p).toEqual({ uuid: U1, 物件名称: '有明', 部位名称: '内梁', 製品番号: '4B-7', 型枠番号: 'No.10', 製造ライン名称: '１ライン', 打設完了日: '', ステータス: '補修完了' });
    const find = calls.find((c) => c.url.includes('_find'));
    expect(find.url).toContain('/databases/品質管理システム/layouts/L001.4_製品詳細_mst製品/_find');
    expect(find.body.query).toEqual([{ UUID: '==' + U1 }]);
  });

  it('該当なし（401）は null', async () => {
    const { fetch } = fakeFm({ find: (u, b, reply) => reply(401) });
    expect(await createFmClient({ user: 'u', pass: 'p', fetch }).productByUuid(U1)).toBeNull();
  });

  it('トークンを使い回し、毎回ログインしない', async () => {
    const { fetch, calls } = fakeFm({ find: (u, b, reply) => reply(0, { data: [{ fieldData: {} }] }) });
    const fm = createFmClient({ user: 'u', pass: 'p', fetch });
    await fm.productByUuid(U1);
    await fm.productByUuid(U1);
    expect(calls.filter((c) => c.url.endsWith('/sessions'))).toHaveLength(1);
  });

  it('トークン失効（952）なら取り直して1回だけ再試行する', async () => {
    let n = 0;
    const { fetch, calls } = fakeFm({ find: (u, b, reply) => (n++ === 0 ? reply(952) : reply(0, { data: [{ fieldData: { 製品番号: '4B-7' } }] })) });
    const p = await createFmClient({ user: 'u', pass: 'p', fetch }).productByUuid(U1);
    expect(p.製品番号).toBe('4B-7');
    expect(calls.filter((c) => c.url.endsWith('/sessions'))).toHaveLength(2);
  });

  it('認証失敗・資格情報なしは FmError', async () => {
    const { fetch } = fakeFm({ login: (c, reply) => reply(212), find: () => {} });
    await expect(createFmClient({ user: 'u', pass: 'bad', fetch }).productByUuid(U1)).rejects.toBeInstanceOf(FmError);
    await expect(createFmClient({ user: '', pass: '', fetch }).productByUuid(U1)).rejects.toBeInstanceOf(FmError);
  });

  it('日本語の資格情報でも Basic 認証を作れる', async () => {
    const { fetch, calls } = fakeFm({ find: (u, b, reply) => reply(401) });
    await createFmClient({ user: 'ユーザー', pass: 'p', fetch }).productByUuid(U1);
    const auth = calls[0].auth.replace('Basic ', '');
    expect(new TextDecoder().decode(Uint8Array.from(atob(auth), (c) => c.charCodeAt(0)))).toBe('ユーザー:p');
  });
});

describe('productsByNumber', () => {
  it('D1002 で製品番号→UUID、L001.4 で UUID→名称。物件名順に並べる', async () => {
    const names = { [U1]: 'ありあけ', [U2]: 'よこはま' };
    const { fetch, calls } = fakeFm({
      find: (u, body, reply) => {
        if (u.includes('D1002')) return reply(0, { data: [{ fieldData: { UUID: U2.toLowerCase() } }, { fieldData: { UUID: U1 } }, { fieldData: { UUID: '' } }] });
        const uuid = body.query[0].UUID.slice(2);
        return reply(0, { data: [{ fieldData: { 物件名称: names[uuid], 製品番号: '4B-1' } }] });
      },
    });
    const r = await createFmClient({ user: 'u', pass: 'p', fetch }).productsByNumber('4B-1');
    expect(r.truncated).toBe(false);
    expect(r.products.map((p) => [p.uuid, p.物件名称])).toEqual([[U1, 'ありあけ'], [U2, 'よこはま']]);
    const d1002 = calls.find((c) => c.url.includes('D1002'));
    expect(d1002.url).toContain('/databases/基幹システム/');
    expect(d1002.body.query).toEqual([{ 製品番号: '==4B-1' }]);
  });

  it('候補が多すぎるときは上限で切って truncated', async () => {
    const many = Array.from({ length: MAX_CANDIDATES + 1 }, (_, i) => ({ fieldData: { UUID: `00000000-0000-0000-0000-${String(i).padStart(12, '0')}` } }));
    const { fetch } = fakeFm({ find: (u, b, reply) => (u.includes('D1002') ? reply(0, { data: many }) : reply(0, { data: [{ fieldData: { 物件名称: 'x' } }] })) });
    const r = await createFmClient({ user: 'u', pass: 'p', fetch }).productsByNumber('*');
    expect(r.truncated).toBe(true);
    expect(r.products).toHaveLength(MAX_CANDIDATES);
  });

  it('該当なしは空配列', async () => {
    const { fetch } = fakeFm({ find: (u, b, reply) => reply(401) });
    expect(await createFmClient({ user: 'u', pass: 'p', fetch }).productsByNumber('ZZ')).toEqual({ products: [], truncated: false });
  });
});
