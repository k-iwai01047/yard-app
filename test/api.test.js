import { env, SELF } from 'cloudflare:test';
import { describe, it, expect, beforeEach } from 'vitest';
import { handleApi } from '../src/index.js';

const U1 = '969CBEC3-A1D8-AF4A-97F3-039A5CE71125';
const U2 = 'D344CB3D-E61D-0000-0000-000000000002';

const placement = (over = {}) => ({
  site_name: '(仮称)有明北3-1地区', part_name: '4B-7', part_type: '内梁',
  mfg_date: '2026年5月8日', seizou_line: '１ライン', mold_no: '型枠No.10',
  x: 100.5, y: -20, layer: 2, address: 'A-1', ...over,
});

// FileMaker を使わない API 用のダミー
const noFm = { productByUuid: async () => { throw new Error('FM should not be called'); }, productsByNumber: async () => { throw new Error('FM should not be called'); } };

const call = (method, path, body, fm = noFm, headers = {}) =>
  handleApi(new Request(`https://yard.test${path}`, {
    method, headers: { 'Content-Type': 'application/json', ...headers }, body: body === undefined ? undefined : JSON.stringify(body),
  }), env, fm);

async function logs() {
  const { results } = await env.DB.prepare('SELECT product_uuid, action, before_json, after_json, by FROM placement_log ORDER BY id').all();
  return results;
}

beforeEach(async () => {
  await env.DB.batch([
    env.DB.prepare('DELETE FROM placements'),
    env.DB.prepare('DELETE FROM placement_log'),
    env.DB.prepare('DELETE FROM cell_capacities'),
  ]);
});

describe('placements', () => {
  it('登録すると一覧に出て、履歴に register が残る', async () => {
    const res = await call('PUT', `/api/placements/${U1.toLowerCase()}`, placement());
    expect(res.status).toBe(200);
    expect((await res.json()).action).toBe('register');

    const list = await (await call('GET', '/api/placements')).json();
    expect(list.placements).toHaveLength(1);
    expect(list.placements[0]).toMatchObject({ product_uuid: U1, part_name: '4B-7', layer: 2, x: 100.5, updated_by: 'tester@example.com' });

    const l = await logs();
    expect(l).toHaveLength(1);
    expect(l[0]).toMatchObject({ product_uuid: U1, action: 'register', before_json: null });
  });

  it('同じ製品をもう一度登録すると移動になり、行は1つのまま', async () => {
    await call('PUT', `/api/placements/${U1}`, placement());
    const created = (await (await call('GET', '/api/placements')).json()).placements[0].created_at;

    const res = await call('PUT', `/api/placements/${U1}`, placement({ x: 999, address: 'B-3', layer: 1 }), noFm,
      { 'Cf-Access-Authenticated-User-Email': 'genba@icloud.com' });
    expect((await res.json()).action).toBe('move');

    const list = (await (await call('GET', '/api/placements')).json()).placements;
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ x: 999, address: 'B-3', layer: 1, created_at: created, updated_by: 'genba@icloud.com' });

    const l = await logs();
    expect(l.map((r) => r.action)).toEqual(['register', 'move']);
    expect(JSON.parse(l[1].before_json).address).toBe('A-1');
    expect(JSON.parse(l[1].after_json).address).toBe('B-3');
  });

  it('物件が違えば同じ製品番号でも別の製品として並存できる', async () => {
    await call('PUT', `/api/placements/${U1}`, placement());
    await call('PUT', `/api/placements/${U2}`, placement({ site_name: '(仮称)横浜市北仲通5' }));
    expect((await (await call('GET', '/api/placements')).json()).placements).toHaveLength(2);
  });

  it('出荷すると一覧から消え、履歴に ship が残る', async () => {
    await call('PUT', `/api/placements/${U1}`, placement());
    const res = await call('POST', `/api/placements/${U1}/ship`);
    expect(res.status).toBe(200);
    expect((await res.json()).removed.part_name).toBe('4B-7');
    expect((await (await call('GET', '/api/placements')).json()).placements).toHaveLength(0);
    expect((await logs()).map((r) => r.action)).toEqual(['register', 'ship']);
  });

  it('削除（誤登録の取消）は履歴に delete が残る。無い製品は 404', async () => {
    await call('PUT', `/api/placements/${U1}`, placement());
    expect((await call('DELETE', `/api/placements/${U1}`)).status).toBe(200);
    expect((await call('DELETE', `/api/placements/${U1}`)).status).toBe(404);
    expect((await call('POST', `/api/placements/${U2}/ship`)).status).toBe(404);
    expect((await logs()).map((r) => r.action)).toEqual(['register', 'delete']);
  });

  it('マス外（address なし）も登録できる', async () => {
    await call('PUT', `/api/placements/${U1}`, placement({ address: null }));
    expect((await (await call('GET', '/api/placements')).json()).placements[0].address).toBeNull();
  });

  it.each([
    ['UUID が不正', 'not-a-uuid', placement(), 'invalid_uuid'],
    ['物件名なし', U1, placement({ site_name: '' }), 'bad_request'],
    ['製品番号なし', U1, placement({ part_name: undefined }), 'bad_request'],
    ['段数が範囲外', U1, placement({ layer: 9 }), 'bad_request'],
    ['段数が小数', U1, placement({ layer: 1.5 }), 'bad_request'],
    ['座標が文字列', U1, placement({ x: '1' }), 'bad_request'],
    ['座標が NaN 相当', U1, placement({ y: null }), 'bad_request'],
  ])('不正な入力は 400: %s', async (_, uuid, body, code) => {
    const res = await call('PUT', `/api/placements/${uuid}`, body);
    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe(code);
    expect(await logs()).toHaveLength(0);
  });

  it('本文が JSON でなければ 400', async () => {
    const res = await handleApi(new Request(`https://yard.test/api/placements/${U1}`, { method: 'PUT', body: 'xx' }), env, noFm);
    expect(res.status).toBe(400);
  });
});

describe('capacities', () => {
  it('設定・上書き・削除ができる', async () => {
    let r = await (await call('PUT', '/api/capacities', { address: 'A-1', part_type: '内梁', quantity: 6 })).json();
    expect(r.capacities).toEqual({ 'A-1': { 内梁: 6 } });
    await call('PUT', '/api/capacities', { address: 'A-1', part_type: '外梁', quantity: 4 });
    r = await (await call('PUT', '/api/capacities', { address: 'A-1', part_type: '内梁', quantity: 8 })).json();
    expect(r.capacities).toEqual({ 'A-1': { 内梁: 8, 外梁: 4 } });
    r = await (await call('PUT', '/api/capacities', { address: 'A-1', part_type: '内梁', quantity: null })).json();
    expect(r.capacities).toEqual({ 'A-1': { 外梁: 4 } });
    expect((await (await call('GET', '/api/capacities')).json()).capacities).toEqual({ 'A-1': { 外梁: 4 } });
  });

  it.each([0, -1, 2.5, '3'])('quantity=%s は 400', async (q) => {
    expect((await call('PUT', '/api/capacities', { address: 'A-1', part_type: '内梁', quantity: q })).status).toBe(400);
  });
});

describe('product（FileMaker 経由）', () => {
  const product = { uuid: U1, 物件名称: '(仮称)有明北3-1地区', 製品番号: '4B-7' };

  it('UUID で取得（小文字でも大文字に正規化して問い合わせる）', async () => {
    let asked;
    const fm = { productByUuid: async (u) => { asked = u; return product; } };
    const res = await call('GET', `/api/product/${U1.toLowerCase()}`, undefined, fm);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(product);
    expect(asked).toBe(U1);
  });

  it('見つからなければ 404、UUID 不正は 400', async () => {
    const fm = { productByUuid: async () => null };
    expect((await call('GET', `/api/product/${U1}`, undefined, fm)).status).toBe(404);
    expect((await call('GET', '/api/product/xyz', undefined, fm)).status).toBe(400);
  });

  it('製品番号で候補一覧', async () => {
    let asked;
    const fm = { productsByNumber: async (n) => { asked = n; return { products: [product], truncated: false }; } };
    const res = await call('GET', `/api/products?no=${encodeURIComponent(' 4B-7 ')}`, undefined, fm);
    expect(await res.json()).toEqual({ products: [product], truncated: false });
    expect(asked).toBe('4B-7');
    expect((await call('GET', '/api/products?no=', undefined, fm)).status).toBe(400);
  });

  it('FileMaker の障害は 503 で、内部メッセージを出さない', async () => {
    const { FmError } = await import('../src/fm.js');
    const fm = { productByUuid: async () => { throw new FmError('FileMaker 認証失敗 (212)'); } };
    const res = await call('GET', `/api/product/${U1}`, undefined, fm);
    expect(res.status).toBe(503);
    expect(JSON.stringify(await res.json())).not.toContain('212');
  });
});

describe('Worker 全体', () => {
  it('/ は画面（index.html）を返す', async () => {
    const res = await SELF.fetch('https://yard.test/');
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('ストックヤード');
  });

  it('DXF を配信する', async () => {
    const res = await SELF.fetch('https://yard.test/dxf/yard-map.dxf');
    expect(res.status).toBe(200);
  });

  it('旧 fm-proxy の生プロキシ（FileMaker への素通し）は存在しない', async () => {
    const res = await SELF.fetch('https://yard.test/api/fmi/data/v1/databases');
    expect(res.status).toBe(404);
    const res2 = await SELF.fetch('https://yard.test/fmi/data/v1/databases');
    expect(res2.headers.get('content-type') || '').not.toContain('json');
  });

  it('/api/me は利用者を返す', async () => {
    const res = await SELF.fetch('https://yard.test/api/me');
    expect(await res.json()).toEqual({ user: 'tester@example.com' });
  });
});
