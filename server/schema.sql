-- SQLite 初始化结构：只创建缺失对象，不删除已有会话或业务数据。

PRAGMA journal_mode=WAL;

PRAGMA foreign_keys=ON;

-- 调查会话及结构化上下文
CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  createdAt TEXT NOT NULL,
  updatedAt TEXT NOT NULL,
  context TEXT NOT NULL DEFAULT '{}'
);

-- 每次调查的执行状态
CREATE TABLE IF NOT EXISTS runs (
  id TEXT PRIMARY KEY,
  sessionId TEXT REFERENCES sessions(id) ON DELETE CASCADE,
  status TEXT NOT NULL,
  error TEXT,
  createdAt TEXT NOT NULL,
  wire TEXT NOT NULL DEFAULT '[]'
);

-- 用户与助手消息
CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY,
  sessionId TEXT REFERENCES sessions(id) ON DELETE CASCADE,
  runId TEXT REFERENCES runs(id) ON DELETE CASCADE,
  role TEXT NOT NULL,
  content TEXT NOT NULL,
  status TEXT NOT NULL,
  createdAt TEXT NOT NULL
);

-- 工具调用参数及完整结果
CREATE TABLE IF NOT EXISTS tool_calls (
  id TEXT PRIMARY KEY,
  sessionId TEXT REFERENCES sessions(id) ON DELETE CASCADE,
  runId TEXT REFERENCES runs(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  label TEXT NOT NULL,
  args TEXT NOT NULL,
  result TEXT,
  status TEXT NOT NULL,
  createdAt TEXT NOT NULL
);

-- 可按游标回放的运行事件
CREATE TABLE IF NOT EXISTS events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  runId TEXT REFERENCES runs(id) ON DELETE CASCADE,
  type TEXT NOT NULL,
  data TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS events_run ON events(runId,seq);

CREATE INDEX IF NOT EXISTS messages_session ON messages(sessionId);

-- 模拟客户基础档案
CREATE TABLE IF NOT EXISTS customers (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  region TEXT NOT NULL,
  county TEXT NOT NULL,
  capacity INTEGER,
  contractStart TEXT,
  contractEnd TEXT,
  purpose TEXT
);

-- 原始异常记录，查询时按业务口径去重
CREATE TABLE IF NOT EXISTS anomalies (
  id TEXT PRIMARY KEY,
  customerId TEXT REFERENCES customers(id),
  month TEXT,
  theme TEXT,
  sourceKey TEXT,
  ruleVersion TEXT
);

-- 与模拟客户关联的合成工单
CREATE TABLE IF NOT EXISTS work_orders (
  id TEXT PRIMARY KEY,
  customerId TEXT REFERENCES customers(id),
  theme TEXT,
  status TEXT,
  conclusion TEXT,
  evidence TEXT,
  updatedAt TEXT
);

-- 客户月度电量，单位 kWh
CREATE TABLE IF NOT EXISTS energy (
  customerId TEXT REFERENCES customers(id),
  month TEXT,
  kwh INTEGER,
  PRIMARY KEY(customerId,month)
);

-- 最近完整轮次的检查点
CREATE TABLE IF NOT EXISTS harness_checkpoints (
  runId TEXT PRIMARY KEY REFERENCES runs(id) ON DELETE CASCADE,
  state TEXT NOT NULL,
  updatedAt TEXT NOT NULL
);

-- 运行中的补充指令及后续追问
CREATE TABLE IF NOT EXISTS agent_queue (
  id TEXT PRIMARY KEY,
  sessionId TEXT REFERENCES sessions(id) ON DELETE CASCADE,
  runId TEXT REFERENCES runs(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  content TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  createdAt TEXT NOT NULL
);

-- 模拟数据版本与来源信息
CREATE TABLE IF NOT EXISTS mock_metadata (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

-- 来源字段与数据质量标记
CREATE TABLE IF NOT EXISTS customer_profiles (
  customerId TEXT PRIMARY KEY REFERENCES customers(id),
  data TEXT NOT NULL
);

-- 不与客户强行关联的来源工单
CREATE TABLE IF NOT EXISTS reference_orders (
  id TEXT PRIMARY KEY,
  data TEXT NOT NULL
);

-- 独立的典型日电量曲线模板
CREATE TABLE IF NOT EXISTS curve_templates (
  id TEXT PRIMARY KEY,
  data TEXT NOT NULL
);

-- 业务规则版本和生效日期
CREATE TABLE IF NOT EXISTS rule_versions (
  theme TEXT,
  version TEXT,
  effectiveFrom TEXT,
  description TEXT,
  PRIMARY KEY(theme,version)
);

-- 独立事件历史：旧工单快照不自动冒充审核、复检记录。
CREATE TABLE IF NOT EXISTS inspection_events (
  id TEXT PRIMARY KEY,
  orderId TEXT NOT NULL,
  customerId TEXT NOT NULL REFERENCES customers(id),
  theme TEXT NOT NULL,
  occurredAt TEXT NOT NULL,
  recordedAt TEXT NOT NULL,
  workflow TEXT NOT NULL,
  conclusion TEXT NOT NULL CHECK(conclusion IN ('confirmed','normal','insufficient','unknown')),
  reviewStatus TEXT NOT NULL CHECK(reviewStatus IN ('pending','approved','rejected')),
  rectification TEXT NOT NULL,
  reinspection TEXT NOT NULL,
  reasonCode TEXT,
  evidence TEXT NOT NULL,
  provenance TEXT NOT NULL CHECK(provenance IN ('measured','synthetic'))
);
CREATE INDEX IF NOT EXISTS inspection_customer ON inspection_events(customerId,occurredAt);

-- 客户实测/合成分时数据分开标识；不将典型曲线复制成客户实测。
CREATE TABLE IF NOT EXISTS load_readings (
  customerId TEXT NOT NULL REFERENCES customers(id),
  day TEXT NOT NULL,
  slot INTEGER NOT NULL CHECK(slot BETWEEN 0 AND 95),
  kwh REAL NOT NULL CHECK(kwh >= 0),
  provenance TEXT NOT NULL CHECK(provenance IN ('measured','synthetic')),
  PRIMARY KEY(customerId,day,slot)
);

-- 会话内完整筛选集合；后续草稿使用原集合，避免将最后一页当作全部。
CREATE TABLE IF NOT EXISTS investigation_selections (
  id TEXT PRIMARY KEY,
  sessionId TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  dataset TEXT NOT NULL,
  filters TEXT NOT NULL,
  customerIds TEXT NOT NULL,
  createdAt TEXT NOT NULL
);
