// yard-app Worker: 画面（public/ の静的ファイル）と API を同一オリジンで配信する
//
//   GET    /api/me                          ログイン中の利用者
//   GET    /api/placements                  置き場一覧
//   PUT    /api/placements/:uuid            登録・移動
//   POST   /api/placements/:uuid/ship       出荷
//   DELETE /api/placements/:uuid            誤登録の取消
//   GET    /api/capacities                  マス容量一覧
//   PUT    /api/capacities                  マス容量の設定 { address, part_type, quantity|null }
//   GET    /api/product/:uuid               FileMaker 製品情報（QR 読取）
//   GET    /api/products?no=製品番号         FileMaker 製品番号検索（候補一覧）

import { createFmClient, isUuid, FmError } from './fm.js';
import { authenticate, AuthError } from './auth.js';
import * as store from './db.js';

const json = (data, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' } });
const error = (status, code, message) => json({ error: code, message }, status);

class BadRequest extends Error {}

function str(body, key, { required = false, max = 200 } = {}) {
  const v = body[key];
  if (v == null || v === '') {
    if (required) throw new BadRequest(`${key} は必須です`);
    return '';
  }
  if (typeof v !== 'string' || v.length > max) throw new BadRequest(`${key} が不正です`);
  return v.trim();
}

function num(body, key) {
  const v = body[key];
  if (typeof v !== 'number' || !Number.isFinite(v)) throw new BadRequest(`${key} は数値で指定してください`);
  return v;
}

function parsePlacement(body) {
  const layer = body.layer;
  if (!Number.isInteger(layer) || layer < 1 || layer > 8) throw new BadRequest('layer は 1〜8 の整数で指定してください');
  const address = body.address == null || body.address === '' ? null : str(body, 'address');
  return {
    site_name: str(body, 'site_name', { required: true }),
    part_name: str(body, 'part_name', { required: true }),
    part_type: str(body, 'part_type'),
    mfg_date: str(body, 'mfg_date'),
    seizou_line: str(body, 'seizou_line'),
    mold_no: str(body, 'mold_no'),
    x: num(body, 'x'),
    y: num(body, 'y'),
    layer,
    address,
  };
}

async function readJson(request) {
  try {
    const b = await request.json();
    if (b && typeof b === 'object' && !Array.isArray(b)) return b;
  } catch {}
  throw new BadRequest('JSON の本文が必要です');
}

async function route(request, env, fm, user) {
  const url = new URL(request.url);
  const path = url.pathname;
  const method = request.method;
  let m;

  if (path === '/api/me' && method === 'GET') return json({ user });

  if (path === '/api/placements' && method === 'GET') {
    return json({ placements: await store.listPlacements(env.DB) });
  }

  if ((m = path.match(/^\/api\/placements\/([^/]+)(\/ship)?$/))) {
    const uuid = decodeURIComponent(m[1]).toUpperCase();
    if (!isUuid(uuid)) return error(400, 'invalid_uuid', 'UUID形式が不正です');
    const ship = Boolean(m[2]);
    if (!ship && method === 'PUT') {
      const result = await store.upsertPlacement(env.DB, uuid, parsePlacement(await readJson(request)), user);
      return json(result);
    }
    if ((ship && method === 'POST') || (!ship && method === 'DELETE')) {
      const removed = await store.removePlacement(env.DB, uuid, ship ? 'ship' : 'delete', user);
      return removed ? json({ removed }) : error(404, 'not_found', 'ヤードに該当製品がありません');
    }
    return error(405, 'method_not_allowed', '許可されていない操作です');
  }

  if (path === '/api/capacities' && method === 'GET') {
    return json({ capacities: await store.listCapacities(env.DB) });
  }
  if (path === '/api/capacities' && method === 'PUT') {
    const body = await readJson(request);
    const address = str(body, 'address', { required: true });
    const partType = str(body, 'part_type', { required: true });
    const q = body.quantity;
    if (q !== null && !(Number.isInteger(q) && q > 0)) throw new BadRequest('quantity は 1 以上の整数か null で指定してください');
    await store.setCapacity(env.DB, address, partType, q, user);
    return json({ capacities: await store.listCapacities(env.DB) });
  }

  if ((m = path.match(/^\/api\/product\/([^/]+)$/)) && method === 'GET') {
    const uuid = decodeURIComponent(m[1]).toUpperCase();
    if (!isUuid(uuid)) return error(400, 'invalid_uuid', 'UUID形式が不正です');
    const product = await fm.productByUuid(uuid);
    return product ? json(product) : error(404, 'not_found', '該当製品が見つかりません');
  }

  if (path === '/api/products' && method === 'GET') {
    const no = (url.searchParams.get('no') || '').trim();
    if (!no || no.length > 100) return error(400, 'invalid_number', '製品番号を指定してください');
    return json(await fm.productsByNumber(no));
  }

  return error(404, 'not_found', 'APIが見つかりません');
}

// user は認証済みの利用者。テストから FileMaker クライアントを差し替えられるようにする
export async function handleApi(request, env, user, fm = createFmClient({ user: env.FM_USER, pass: env.FM_PASS })) {
  try {
    return await route(request, env, fm, user);
  } catch (e) {
    if (e instanceof BadRequest) return error(400, 'bad_request', e.message);
    if (e instanceof FmError) {
      console.error(e.message);
      return error(503, 'fm_error', 'FileMakerサーバとの通信に失敗しました');
    }
    console.error(e);
    return error(500, 'internal_error', 'サーバー内部エラー');
  }
}

export default {
  // 画面・図面・API のすべてを認証の内側に置く（wrangler.jsonc の run_worker_first: true）
  async fetch(request, env) {
    const { pathname } = new URL(request.url);
    let user;
    try {
      user = await authenticate(request, env);
    } catch (e) {
      if (!(e instanceof AuthError)) throw e;
      if (pathname.startsWith('/api/')) return error(e.status, 'unauthorized', e.message);
      return new Response(e.message, { status: e.status, headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' } });
    }
    if (pathname.startsWith('/api/')) return handleApi(request, env, user);
    return env.ASSETS.fetch(request);
  },
};
