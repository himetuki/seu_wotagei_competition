/**
 * server/database.js — SQLite 引擎/物化/一次性 JSON→SQLite 迁移回归
 *
 * 隔离：本文件在 require ../utils 之前把 Y_STAGE_RESOURCE_DIR 指向 <workspace>/.tmp 下的
 * 独立目录（utils 在加载时解析 dataDir/sqliteFile），绝不触碰 resource/sqlite 真实库。
 * 覆盖：
 *   - openDatabase：创建引擎、物化内置+模块定义（docs 行 + lowdb 兼容对象）、
 *     首次（dataSource !== v2）把 resource/json/<name>.json 迁移入 SQLite 并删除源文件；
 *   - 已迁移（dataSource=v2）后再启动：跳过 JSON 迁移、读回 SQLite 存量数据；
 *   - materializeDefinition：缺行写默认值、已有行保留存量（INSERT OR IGNORE 语义）。
 */
const fs = require("fs");
const path = require("path");
const { test, runTests, assert } = require("./test-lib");

const TMP_ROOT = path.join(__dirname, "..", ".tmp");
fs.mkdirSync(TMP_ROOT, { recursive: true });
const RESOURCE_DIR = fs.mkdtempSync(path.join(TMP_ROOT, "db-migration-"));
process.env.Y_STAGE_RESOURCE_DIR = RESOURCE_DIR;

const database = require("./database");
const paths = require("./paths.cjs");

test("openDatabase：引擎创建 + 定义物化 + 一次性 JSON→SQLite 迁移；二次启动跳过迁移读回存量", async () => {
  const jsonDir = paths.jsonDir();
  fs.mkdirSync(jsonDir, { recursive: true });
  fs.mkdirSync(paths.sqliteDir(), { recursive: true });
  const legacyDefs = [
    { name: "legacy-doc", defaultValue: { hello: "default", n: 0 } },
    { name: "other-doc", defaultValue: [] },
  ];
  const legacyFile = path.join(jsonDir, "legacy-doc.json");
  fs.writeFileSync(legacyFile, JSON.stringify({ hello: "world", n: 42 }), "utf8");

  let manager = database.createDbManager();
  try {
    await database.openDatabase(manager, [...database.databases, ...legacyDefs]);
    assert.deepStrictEqual(manager.get("legacy-doc").getState(), { hello: "world", n: 42 });
    assert.deepStrictEqual(manager.get("other-doc").getState(), []);
    assert.strictEqual(fs.existsSync(legacyFile), false, "迁移后旧 JSON 文件应被删除");
    assert.strictEqual(manager.engine.getMeta("dataSource"), "v2");
    // 内置定义同样已物化
    assert.deepStrictEqual(manager.get("player1").getState(), []);
    const rows = manager.sql("SELECT name, doc FROM docs WHERE name = ?", ["legacy-doc"]);
    assert.strictEqual(rows.length, 1);
    assert.deepStrictEqual(JSON.parse(rows[0].doc), { hello: "world", n: 42 });
  } finally {
    manager.engine.close();
  }

  // 二次启动（新管理器读取同一 sqlite 文件）：dataSource=v2 → 跳过迁移。
  // 即使磁盘上又出现同名 JSON，也不再迁移/删除它（存量以 SQLite 为准）。
  fs.writeFileSync(legacyFile, JSON.stringify({ hello: "stale-json" }), "utf8");
  manager = database.createDbManager();
  try {
    await database.openDatabase(manager, [...database.databases, ...legacyDefs]);
    assert.deepStrictEqual(manager.get("legacy-doc").getState(), { hello: "world", n: 42 });
    assert.strictEqual(fs.existsSync(legacyFile), true, "已迁移后不再处理 JSON 文件");
    assert.strictEqual(manager.engine.getMeta("dataSource"), "v2");
  } finally {
    manager.engine.close();
  }
});

test("materializeDefinition：未定义行写默认值；已存在行保留存量（INSERT OR IGNORE）", async () => {
  const manager = database.createDbManager();
  try {
    manager.engine = null;
    // 引擎未就绪时安全跳过（不抛错）
    database.materializeDefinition(manager, { name: "skip", defaultValue: { a: 1 } });
    assert.strictEqual(manager.exists("skip"), false);

    await database.openDatabase(manager, database.databases);
    manager.get("player1").setState(["p1"]).write();
    database.materializeDefinition(manager, { name: "player1", defaultValue: ["default"] });
    assert.deepStrictEqual(manager.get("player1").getState(), ["p1"], "已有数据不得被默认值覆盖");
    database.materializeDefinition(manager, { name: "fresh-doc", defaultValue: { x: 1 } });
    assert.deepStrictEqual(manager.get("fresh-doc").getState(), { x: 1 });
    const rows = manager.sql("SELECT doc FROM docs WHERE name = ?", ["fresh-doc"]);
    assert.strictEqual(rows.length, 1);
  } finally {
    if (manager.engine) manager.engine.close();
  }
});

if (require.main === module) {
  runTests("server/database.test.js").then((code) => {
    try { fs.rmSync(RESOURCE_DIR, { recursive: true, force: true }); } catch (e) { /* ignore */ }
    // 与 db.test.js 同理：sql.js WASM 加载后让事件循环先跑一个短定时器再退出
    setTimeout(() => process.exit(code), 20);
  });
}
module.exports = { runTests };
