/**
 * server/cordis/services/db.js — ctx.db 单元测试（Service 版）
 *
 * 隔离策略：绝不触碰 resource/sqlite/y-stage.sqlite 真实库。
 *  - 生命周期/所有权用例用纯假 deps（open/materialize 记录调用，不触引擎）；
 *  - 真实落盘用例在 <workspace>/.tmp 下建随机 sqlite 文件，经 createEngine +
 *    materializeDefinition 直连，结束后清理。
 *
 * 覆盖：installDb provide / get / init / exists / sql / definitions / define 归属与回收 /
 * initialize 幂等 + onReady 时序（就绪前排队、就绪后立即、回调 cleanup 随 fiber 回收）/
 * 热登记（ready 后 define 立即物化）/ 真实 sqlite 写读回环。
 */
const fs = require("fs");
const path = require("path");
const { test, runTests, assert } = require("../../test-lib");
const { Context } = require("cordis");
const { installDb } = require("./db");
const { createDbManager, materializeDefinition } = require("../../database");
const { createEngine, makeLowdbCompat } = require("../../sqlite-store");

const TMP_DIR = path.join(__dirname, "..", "..", "..", ".tmp");

function tmpSqlitePath() {
  fs.mkdirSync(TMP_DIR, { recursive: true });
  return path.join(TMP_DIR, `y-stage-dbtest-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}.sqlite`);
}

function withEngine(file, fn) {
  return (async () => {
    try {
      return await fn();
    } finally {
      try { fs.unlinkSync(file); } catch (e) { /* 可能未产生 */ }
    }
  })();
}

function makeFakeManager() {
  const manager = createDbManager();
  return manager;
}

function makeDeps() {
  const calls = { open: [], materialized: [], logs: [] };
  const deps = {
    manager: makeFakeManager(),
    builtins: [
      { name: "builtin-a", defaultValue: { a: 1 } },
      { name: "builtin-b", defaultValue: {} },
    ],
    open: async (m, defs) => {
      calls.open.push(defs.map((d) => d.name).sort());
    },
    materialize: (m, def) => {
      calls.materialized.push(def.name);
    },
    serverLog: (msg, type) => calls.logs.push([msg, type || "info"]),
  };
  return { deps, calls };
}

test("installDb 向 Context provide ctx.db；API 齐备且 manager 透出", () => {
  const { deps } = makeDeps();
  const ctx = new Context();
  const service = installDb(ctx, deps);
  assert.ok(ctx.db);
  for (const k of ["get", "define", "init", "sql", "exists", "definitions", "initialize", "onReady"]) {
    assert.strictEqual(typeof ctx.db[k], "function", k);
    assert.strictEqual(typeof service[k], "function", k);
  }
  assert.strictEqual(ctx.db.manager, deps.manager);
  assert.strictEqual(ctx.db.ready, false);
});

test("define（就绪前）：只登记定义，不物化；initialize 统一把内置+模块定义交给 open", async () => {
  const { deps, calls } = makeDeps();
  const ctx = new Context();
  installDb(ctx, deps);
  ctx.db.define([{ name: "early", defaultValue: { a: 1 } }, { name: "builtin-a", defaultValue: { a: 2 } }]);
  assert.deepStrictEqual(calls.materialized, []);
  await ctx.db.initialize();
  assert.deepStrictEqual(calls.open, [["builtin-a", "builtin-b", "early"]]);
  assert.strictEqual(ctx.db.ready, true);
  assert.deepStrictEqual(
    ctx.db.definitions().map((d) => `${d.name}:${JSON.stringify(d.defaultValue)}`).sort(),
    ['builtin-a:{"a":2}', "builtin-b:{}", 'early:{"a":1}']
  );
});

test("initialize 幂等：并发/重复调用只打开一次", async () => {
  const { deps, calls } = makeDeps();
  const ctx = new Context();
  installDb(ctx, deps);
  await Promise.all([ctx.db.initialize(), ctx.db.initialize()]);
  await ctx.db.initialize();
  assert.strictEqual(calls.open.length, 1);
});

test("ready 后 define：立即物化（热启用插件场景）", async () => {
  const { deps, calls } = makeDeps();
  const ctx = new Context();
  installDb(ctx, deps);
  await ctx.db.initialize();
  ctx.db.define([{ name: "hot", defaultValue: { x: 1 } }]);
  assert.deepStrictEqual(calls.materialized, ["hot"]);
  assert.ok(ctx.db.definitions().some((d) => d.name === "hot"));
});

test("定义归属：插件纤维 dispose → 其登记的定义被注销（内置与已物化数据不受影响）", async () => {
  const { deps, calls } = makeDeps();
  const ctx = new Context();
  installDb(ctx, deps);
  await ctx.db.initialize();
  const fiber = await ctx.plugin({
    name: "defs-owner",
    inject: ["db"],
    apply(c) {
      c.db.define([{ name: "owned-doc", defaultValue: { n: 1 } }]);
    },
  });
  assert.ok(ctx.db.definitions().some((d) => d.name === "owned-doc"));
  assert.deepStrictEqual(calls.materialized, ["owned-doc"]);
  await fiber.dispose();
  assert.ok(!ctx.db.definitions().some((d) => d.name === "owned-doc"));
  assert.ok(ctx.db.definitions().some((d) => d.name === "builtin-a"));
});

test("定义覆盖保护：后者覆盖同名定义后，先注册方卸载不删除后注册方定义", async () => {
  const { deps } = makeDeps();
  const ctx = new Context();
  installDb(ctx, deps);
  const first = await ctx.plugin({
    name: "first", inject: ["db"],
    apply(c) { c.db.define([{ name: "same", defaultValue: { from: "first" } }]); },
  });
  const second = await ctx.plugin({
    name: "second", inject: ["db"],
    apply(c) { c.db.define([{ name: "same", defaultValue: { from: "second" } }]); },
  });
  await first.dispose();
  assert.deepStrictEqual(ctx.db.definitions().find((d) => d.name === "same").defaultValue, { from: "second" });
  await second.dispose();
  assert.ok(!ctx.db.definitions().some((d) => d.name === "same"));
});

test("onReady：就绪前排队、initialize 后执行；就绪后调用立即执行", async () => {
  const { deps } = makeDeps();
  const ctx = new Context();
  installDb(ctx, deps);
  const order = [];
  await ctx.plugin({
    name: "ready-waiter", inject: ["db"],
    apply(c) { c.db.onReady(() => { order.push("queued"); }); },
  });
  assert.deepStrictEqual(order, []);
  await ctx.db.initialize();
  assert.deepStrictEqual(order, ["queued"]);
  ctx.db.onReady(() => { order.push("immediate"); });
  assert.deepStrictEqual(order, ["queued", "immediate"]);
});

test("onReady：插件在就绪前卸载 → 排队回调被摘除、不再执行", async () => {
  const { deps } = makeDeps();
  const ctx = new Context();
  installDb(ctx, deps);
  const order = [];
  const fiber = await ctx.plugin({
    name: "ready-leaver", inject: ["db"],
    apply(c) { c.db.onReady(() => { order.push("should-not-run"); }); },
  });
  await fiber.dispose();
  await ctx.db.initialize();
  assert.deepStrictEqual(order, []);
});

test("onReady：已就绪时回调返回的 cleanup 随插件 fiber 回收", async () => {
  const { deps } = makeDeps();
  const ctx = new Context();
  installDb(ctx, deps);
  await ctx.db.initialize();
  let cleaned = 0;
  const fiber = await ctx.plugin({
    name: "ready-owner", inject: ["db"],
    apply(c) { c.db.onReady(() => () => { cleaned++; }); },
  });
  assert.strictEqual(cleaned, 0);
  await fiber.dispose();
  assert.strictEqual(cleaned, 1);
});

test("onReady 回调抛错：被捕获记录，不阻断 initialize 与其它回调", async () => {
  const { deps, calls } = makeDeps();
  const ctx = new Context();
  installDb(ctx, deps);
  const ran = [];
  await ctx.plugin({
    name: "bad-ready", inject: ["db"],
    apply(c) {
      c.db.onReady(() => { throw new Error("boom"); });
      c.db.onReady(() => { ran.push("second"); });
    },
  });
  await ctx.db.initialize();
  assert.deepStrictEqual(ran, ["second"]);
  assert.ok(calls.logs.some(([msg, type]) => /onReady/.test(msg) && type === "error"));
});

test("get/init/exists/sql：委托 manager；sql 引擎未初始化时抛错（契约不变）", () => {
  const seen = [];
  const fakeManager = {
    engine: null,
    get(name) { seen.push(["get", name]); return { name }; },
    init(name, def) { seen.push(["init", name, def]); return { name, def }; },
    exists(name) { seen.push(["exists", name]); return false; },
    sql(q) { seen.push(["sql", q]); throw new Error("数据库引擎尚未初始化"); },
  };
  const ctx = new Context();
  installDb(ctx, {
    manager: fakeManager,
    builtins: [],
    open: async () => true,
    materialize: () => {},
    serverLog: () => {},
  });
  assert.deepStrictEqual(ctx.db.get("cached"), { name: "cached" });
  assert.deepStrictEqual(ctx.db.init("x", { v: 1 }), { name: "x", def: { v: 1 } });
  assert.strictEqual(ctx.db.exists("x"), false);
  assert.throws(() => ctx.db.sql("SELECT 1"), /尚未初始化/);
  assert.deepStrictEqual(seen.map((s) => s[0]), ["get", "init", "exists", "sql"]);
});

test("真实落盘回环：initialize 物化内置+模块定义 → write 落盘 → 重建引擎可读回", async () => {
  const file = tmpSqlitePath();
  const manager = createDbManager();
  const ctx = new Context();
  installDb(ctx, {
    manager,
    builtins: [{ name: "persist", defaultValue: { n: 0 } }],
    open: async (m, defs) => {
      m.engine = await createEngine(file);
      for (const d of defs) materializeDefinition(m, d);
    },
    materialize: (m, d) => materializeDefinition(m, d),
    serverLog: () => {},
  });
  await ctx.db.initialize();
  ctx.db.get("persist").setState({ n: 42 }).write();
  ctx.db.define([{ name: "hot", defaultValue: { ok: true } }]);
  const rows = ctx.db.sql("SELECT name, doc FROM docs WHERE name = ?", ["hot"]);
  assert.strictEqual(rows.length, 1);
  assert.deepStrictEqual(JSON.parse(rows[0].doc), { ok: true });
  // 重建引擎读取同一文件（模拟进程重启）
  await withEngine(file, async () => {
    const manager2 = createDbManager();
    manager2.engine = await createEngine(file);
    try {
      const doc = makeLowdbCompat(manager2.engine, "persist", { n: 0 });
      assert.deepStrictEqual(doc.getState(), { n: 42 });
    } finally {
      manager2.engine.close();
    }
  });
  try { manager.engine.close(); } catch (e) { /* ignore */ }
});

if (require.main === module) {
  // Node 24 Windows + sql.js(WASM) 在同一 tick 内 load 后立即 process.exit 会触发 libuv
  // async handle 断言；让事件循环先跑一个短定时器再退出（仅测试进程收尾，不影响生产关闭路径）。
  runTests("server/cordis/services/db.test.js").then((code) => {
    setTimeout(() => process.exit(code), 20);
  });
}
module.exports = { runTests };
