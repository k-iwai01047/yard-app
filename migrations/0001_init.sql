-- 置き場データ初期スキーマ

-- 今ヤードにある製品（1製品1行）。移動は同じ product_uuid の行を更新する
CREATE TABLE placements (
  product_uuid TEXT PRIMARY KEY,          -- FileMaker mst製品.UUID（大文字）
  site_name    TEXT NOT NULL,             -- 物件名称
  part_name    TEXT NOT NULL,             -- 製品番号
  part_type    TEXT NOT NULL DEFAULT '',  -- 部位名称
  mfg_date     TEXT NOT NULL DEFAULT '',  -- 製造日（打設完了日）
  seizou_line  TEXT NOT NULL DEFAULT '',  -- 製造ライン名称
  mold_no      TEXT NOT NULL DEFAULT '',  -- 型枠番号
  x            REAL NOT NULL,             -- DXF 座標
  y            REAL NOT NULL,
  layer        INTEGER NOT NULL CHECK (layer BETWEEN 1 AND 8),  -- 段数
  address      TEXT,                      -- 番地（マス外なら NULL）
  created_at   TEXT NOT NULL,
  updated_at   TEXT NOT NULL,
  updated_by   TEXT NOT NULL
);

-- 操作履歴（登録・移動・出荷・削除）
CREATE TABLE placement_log (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  product_uuid TEXT NOT NULL,
  action       TEXT NOT NULL CHECK (action IN ('register', 'move', 'ship', 'delete')),
  before_json  TEXT,                      -- 操作前の placements 行（JSON）
  after_json   TEXT,                      -- 操作後の placements 行（JSON）
  at           TEXT NOT NULL,
  by           TEXT NOT NULL
);
CREATE INDEX idx_placement_log_uuid ON placement_log (product_uuid, at);
CREATE INDEX idx_placement_log_at   ON placement_log (at);

-- マスごとの部材種別の容量
CREATE TABLE cell_capacities (
  address    TEXT NOT NULL,
  part_type  TEXT NOT NULL,
  quantity   INTEGER NOT NULL CHECK (quantity > 0),
  updated_at TEXT NOT NULL,
  updated_by TEXT NOT NULL,
  PRIMARY KEY (address, part_type)
);
