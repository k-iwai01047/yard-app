// D1 への置き場データ読み書き

const COLUMNS = ['product_uuid', 'site_name', 'part_name', 'part_type', 'mfg_date', 'seizou_line', 'mold_no', 'x', 'y', 'layer', 'address', 'created_at', 'updated_at', 'updated_by'];
const SELECT = `SELECT ${COLUMNS.join(', ')} FROM placements`;

export async function listPlacements(db) {
  const { results } = await db.prepare(`${SELECT} ORDER BY updated_at`).all();
  return results;
}

export async function getPlacement(db, uuid) {
  return db.prepare(`${SELECT} WHERE product_uuid = ?`).bind(uuid).first();
}

const logStmt = (db, uuid, action, before, after, at, by) =>
  db.prepare('INSERT INTO placement_log (product_uuid, action, before_json, after_json, at, by) VALUES (?, ?, ?, ?, ?, ?)')
    .bind(uuid, action, before ? JSON.stringify(before) : null, after ? JSON.stringify(after) : null, at, by);

// 登録または移動（同じ製品が既にあれば置き場を更新）。{ placement, action }
export async function upsertPlacement(db, uuid, input, by, now = new Date().toISOString()) {
  const before = await getPlacement(db, uuid);
  const after = {
    product_uuid: uuid,
    ...input,
    created_at: before?.created_at ?? now,
    updated_at: now,
    updated_by: by,
  };
  const action = before ? 'move' : 'register';
  await db.batch([
    db.prepare(`INSERT INTO placements (${COLUMNS.join(', ')}) VALUES (${COLUMNS.map(() => '?').join(', ')})
      ON CONFLICT (product_uuid) DO UPDATE SET ${COLUMNS.filter((c) => c !== 'product_uuid' && c !== 'created_at').map((c) => `${c} = excluded.${c}`).join(', ')}`)
      .bind(...COLUMNS.map((c) => after[c])),
    logStmt(db, uuid, action, before, after, now, by),
  ]);
  return { placement: after, action };
}

// 出荷（ship）または誤登録の取消（delete）。対象が無ければ null
export async function removePlacement(db, uuid, action, by, now = new Date().toISOString()) {
  const before = await getPlacement(db, uuid);
  if (!before) return null;
  await db.batch([
    db.prepare('DELETE FROM placements WHERE product_uuid = ?').bind(uuid),
    logStmt(db, uuid, action, before, null, now, by),
  ]);
  return before;
}

// { address: { part_type: quantity } }
export async function listCapacities(db) {
  const { results } = await db.prepare('SELECT address, part_type, quantity FROM cell_capacities').all();
  const out = {};
  for (const r of results) (out[r.address] ??= {})[r.part_type] = r.quantity;
  return out;
}

// quantity が null なら削除
export async function setCapacity(db, address, partType, quantity, by, now = new Date().toISOString()) {
  if (quantity == null) {
    await db.prepare('DELETE FROM cell_capacities WHERE address = ? AND part_type = ?').bind(address, partType).run();
    return;
  }
  await db.prepare(`INSERT INTO cell_capacities (address, part_type, quantity, updated_at, updated_by) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT (address, part_type) DO UPDATE SET quantity = excluded.quantity, updated_at = excluded.updated_at, updated_by = excluded.updated_by`)
    .bind(address, partType, quantity, now, by).run();
}
