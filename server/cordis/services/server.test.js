/**
 * server/cordis/services/server.js — ctx.server 单元测试（Service 版，真实 cordis + y-router）
 *
 * 覆盖：
 *   - ctx.server.app / log（空格拼接 + 级别透传）/ route 回调形状 (scope, { db, serverLog, dataDir })
 *   - 路由归属：root 直接注册；包装插件（__bindScope）；未包装插件自动 scope；异步注册；
 *     子插件继承父插件 scope；fiber.dispose → 路由物理移除（404）
 *   - drainScope / resumeScope 排空语义
 *   - 装配器 BackendSupervisor（经 assembleBackend 全链路）：
 *     挂载/卸载、toggle 并发串行 + 排空先于 dispose、config 用 fiber.update 原生更新（保持 fiber uid）、
 *     reload 逐出缓存、失败挂载不残留 503、PENDING inject 识别、动态服务 provider 唤醒依赖方
 */
const fs = require("fs");
const path = require("path");
const { test, runTests, assert, dispatch } = require("../../test-lib");
const { createApp } = require("../../http");
const { createBackendRoot } = require("../kernel.cjs");
const { wrapPlugin, assembleBackend } = require("../loader");
const { createDbManager } = require("../../database");
const paths = require("../../paths.cjs");
const utils = require("../../utils");

const TMP_DIR = path.join(__dirname, "..", "..", "..", ".tmp");

function workTmp(name) {
  fs.mkdirSync(TMP_DIR, { recursive: true });
  const p = path.join(TMP_DIR, name);
  try { fs.unlinkSync(p); } catch (e) { /* ignore */ }
  return p;
}

const fakeDatabase = {
  databases: [],
  openDatabase: async () => true,
  materializeDefinition: () => {},
};

function makeRoot() {
  const app = createApp();
  const logs = [];
  const { ctx } = createBackendRoot({
    app,
    dbManager: createDbManager(),
    database: fakeDatabase,
    paths,
    safe: utils,
    joinPath: path.join,
    serverLog: (msg, type) => logs.push(type ? `${msg}|${type}` : String(msg)),
  });
  return { app, ctx, logs };
}

test("ctx.server.app 即注入的 app；log() 汇入 serverLog（空格拼接与级别透传）", () => {
  const { app, ctx, logs } = makeRoot();
  assert.strictEqual(ctx.server.app, app);
  ctx.server.log("a", 1, true);
  ctx.server.log("warn-msg", "warn");
  ctx.server.log("err-msg", "error");
  assert.deepStrictEqual(logs, ["a 1 true", "warn-msg|warn", "err-msg|error"]);
});

test("route(cb) 非函数回调抛错", () => {
  const { ctx } = makeRoot();
  assert.throws(() => ctx.server.route(null), /回调/);
  assert.throws(() => ctx.server.route("nope"), /回调/);
});

test("route(cb) 注入形状 (scope, { db, serverLog, dataDir })；root 调用 scope 标为 root", () => {
  const { app, ctx } = makeRoot();
  let seenArgs = null;
  ctx.server.route((a, inject) => { seenArgs = { app: a, inject }; });
  for (const k of ["get", "post", "put", "delete", "all", "use"]) {
    assert.strictEqual(typeof seenArgs.app[k], "function", k);
  }
  assert.strictEqual(seenArgs.app.__scope, "root");
  assert.strictEqual(ctx.server.app, app);
  assert.deepStrictEqual(Object.keys(seenArgs.inject).sort(), ["dataDir", "db", "serverLog"]);
  assert.strictEqual(typeof seenArgs.inject.db.get, "function");
  assert.strictEqual(typeof seenArgs.inject.db.define, "function");
});

test("root 直接注册的 route：可服务且无 scope 清理（持久层）", () => {
  const { app, ctx } = makeRoot();
  ctx.server.route((a) => {
    a.get("/probe-root", (req, res) => res.json({ ok: 1 }));
  });
  const { res } = dispatch(app, "GET", "/probe-root");
  assert.strictEqual(res.statusCode, 200);
  assert.strictEqual(res.body(), '{"ok":1}');
});

test("包装插件：route 归入 plugin:<id> scope；fiber.dispose 后物理移除 404，他插件不受影响", async () => {
  const { app, ctx } = makeRoot();
  const p1 = {
    name: "p1",
    inject: ["server"],
    apply(c) {
      c.server.route((a) => {
        c.effect(() => () => {}); // 无关 effect
        a.get("/p1", (req, res) => res.end("one"));
      });
    },
  };
  const p2 = {
    name: "p2",
    inject: ["server"],
    apply(c) {
      c.server.route((a) => a.get("/p2", (req, res) => res.end("two")));
    },
  };
  const f1 = await ctx.plugin(wrapPlugin(p1, "p1"));
  const f2 = await ctx.plugin(wrapPlugin(p2, "p2"));
  assert.strictEqual(dispatch(app, "GET", "/p1").res.body(), "one");
  assert.strictEqual(dispatch(app, "GET", "/p2").res.body(), "two");
  await f1.dispose();
  assert.strictEqual(dispatch(app, "GET", "/p1").res.statusCode, 404);
  assert.strictEqual(dispatch(app, "GET", "/p2").res.body(), "two");
  await f2.dispose();
  assert.strictEqual(dispatch(app, "GET", "/p2").res.statusCode, 404);
});

test("未包装插件：自动 scope，同样随 fiber.dispose 物理移除", async () => {
  const { app, ctx } = makeRoot();
  const fiber = await ctx.plugin({
    name: "direct",
    inject: ["server"],
    apply(c) {
      let scopeSeen = null;
      c.server.route((a) => {
        scopeSeen = a.__scope;
        a.get("/direct", (req, res) => res.end("direct"));
      });
      assert.ok(/^plugin:auto:\d+$/.test(scopeSeen), `scope=${scopeSeen}`);
    },
  });
  assert.strictEqual(dispatch(app, "GET", "/direct").res.statusCode, 200);
  await fiber.dispose();
  assert.strictEqual(dispatch(app, "GET", "/direct").res.statusCode, 404);
});

test("异步注册路由：仍归属发起调用的插件 fiber，dispose 时一并移除", async () => {
  const { app, ctx } = makeRoot();
  let registered = false;
  const fiber = await ctx.plugin(wrapPlugin({
    name: "late",
    inject: ["server"],
    apply(c) {
      setTimeout(() => {
        c.server.route((a) => a.get("/late", (req, res) => res.end("late")));
        registered = true;
      }, 10);
    },
  }, "late"));
  await new Promise((r) => setTimeout(r, 30));
  assert.strictEqual(registered, true);
  assert.strictEqual(dispatch(app, "GET", "/late").res.statusCode, 200);
  await fiber.dispose();
  assert.strictEqual(dispatch(app, "GET", "/late").res.statusCode, 404);
});

test("子插件继承父插件 scope：父 dispose 一并移除子路由；子 dispose 不影响父路由", async () => {
  const { app, ctx } = makeRoot();
  let childFiber = null;
  const parent = await ctx.plugin(wrapPlugin({
    name: "parent",
    inject: ["server"],
    apply(c) {
      c.server.route((a) => a.get("/parent", (req, res) => res.end("parent")));
      childFiber = c.plugin({
        name: "child",
        inject: ["server"],
        apply(cc) {
          cc.server.route((a) => a.get("/child", (req, res) => res.end("child")));
        },
      });
    },
  }, "parent"));
  await new Promise((r) => setTimeout(r, 10));
  assert.strictEqual(dispatch(app, "GET", "/child").res.statusCode, 200);
  await childFiber.dispose();
  assert.strictEqual(dispatch(app, "GET", "/child").res.statusCode, 404);
  assert.strictEqual(dispatch(app, "GET", "/parent").res.statusCode, 200);
  await parent.dispose();
  assert.strictEqual(dispatch(app, "GET", "/parent").res.statusCode, 404);
});

test("已卸载上下文再 route：抛错，不注册脏层", async () => {
  const { app, ctx } = makeRoot();
  let saved = null;
  const fiber = await ctx.plugin(wrapPlugin({
    name: "late-ctx", inject: ["server"],
    apply(c) { saved = c; },
  }, "late-ctx"));
  await fiber.dispose();
  assert.throws(() => saved.server.route((a) => a.get("/after", (req, res) => res.end("x"))), /卸载|inactive/i);
  assert.strictEqual(dispatch(app, "GET", "/after").res.statusCode, 404);
});

test("drainScope 等在飞慢请求；排空期新请求 503；resume 后恢复 200", async () => {
  const { app, ctx } = makeRoot();
  let finish;
  const probe = {
    name: "__drain_probe",
    inject: ["server"],
    apply(c) {
      c.server.route((a) => {
        a.get("/__slow", (req, res) => { finish = () => res.json({ ok: 1 }); });
      });
    },
  };
  await ctx.plugin(wrapPlugin(probe, "__drain_probe"));
  const slow = dispatch(app, "GET", "/__slow"); // handler 已执行、响应挂起
  let settled = null;
  const drainP = ctx.server.drainScope("plugin:__drain_probe").then((v) => { settled = v; });
  await new Promise(setImmediate);
  assert.strictEqual(settled, null); // 在飞未归零 → 等待
  const blocked = dispatch(app, "GET", "/__slow");
  assert.strictEqual(blocked.res.statusCode, 503);
  assert.strictEqual(JSON.parse(blocked.res.body()).error, "plugin __drain_probe is reloading");
  finish();
  await drainP;
  assert.strictEqual(settled.forced, false);
  assert.strictEqual(slow.res.statusCode, 200);
  ctx.server.resumeScope("plugin:__drain_probe");
  assert.strictEqual(dispatch(app, "GET", "/__slow").res.statusCode, 200);
});

// ---------- 装配器 BackendSupervisor 全链路（临时探针插件 + 临时清单） ----------

function writeProbeModule(dirName, source) {
  const dir = path.join(paths.modulesDir(), dirName);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "plugin.js"), source, "utf8");
  return dir;
}

const slowProbeSrc = (extra = "") => [
  "const g = globalThis;",
  "module.exports = {",
  '  name: "unit-probe",',
  '  inject: ["server"],',
  "  apply(ctx, config) {",
  "    g.__unitApplies = (g.__unitApplies || 0) + 1;",
  "    g.__unitUids = g.__unitUids || [];",
  "    g.__unitUids.push(ctx.fiber.uid);",
  "    const v = config && config.v !== undefined ? config.v : 0;",
  "    ctx.effect(() => () => { g.__unitDisposals = (g.__unitDisposals || 0) + 1; });",
  "    ctx.server.route((app) => {",
  '      app.get("/unit-probe", (req, res) => {',
  "        setTimeout(() => res.json({ gen: g.__unitApplies, v }), 30);",
  "      });",
  "      app.get('/__unit_cfg', (req, res) => res.json({ v }));",
  "    });",
  extra,
  "  },",
  "};",
].join("\n");

async function assembleTemp(plugins, files = []) {
  const manifestPath = workTmp(`plugins.unit-${Date.now()}-${Math.random().toString(36).slice(2)}.json`);
  fs.writeFileSync(manifestPath, JSON.stringify({
    provider: { server: "y-router", db: "sqlite" },
    plugins,
  }));
  const created = [];
  for (const [name, src] of files) created.push(writeProbeModule(name, src));
  const app = createApp();
  const result = await assembleBackend({
    app,
    pluginsPath: manifestPath,
    serverLog: () => {},
    database: fakeDatabase,
  });
  return { app, result, manifestPath, created };
}

function cleanupTemp(ctx) {
  for (const d of (ctx && ctx.created) || []) {
    try { fs.rmSync(d, { recursive: true, force: true }); } catch (e) { /* ignore */ }
  }
  try { fs.unlinkSync(ctx.manifestPath); } catch (e) { /* ignore */ }
}

test("assembleBackend：挂载探针、assembly 服务可用、模块页面/清单写读正常", async () => {
  const g = globalThis;
  g.__unitApplies = 0; g.__unitUids = []; g.__unitDisposals = 0;
  const t = await assembleTemp(
    [{ target: "modules/unit-probe", enabled: true, config: { v: 7 } }],
    [["unit-probe", slowProbeSrc()]]
  );
  try {
    assert.strictEqual(t.result.errors.length, 0, t.result.errors.map((e) => e.message).join(";"));
    assert.strictEqual(t.result.migrated.join(","), "unit-probe");
    assert.strictEqual(t.result.legacy.length, 0);
    assert.ok(t.result.ctx.assembly && typeof t.result.ctx.assembly.status === "function");
    assert.strictEqual(g.__unitApplies, 1);
    const r = dispatch(t.app, "GET", "/__unit_cfg");
    assert.strictEqual(r.res.statusCode, 200);
    assert.deepStrictEqual(JSON.parse(r.res.body()), { v: 7 });
    const status = t.result.ctx.assembly.status();
    assert.strictEqual(status.backend[0].mounted, true);
    assert.strictEqual(status.backend[0].kind, "plugin");
  } finally {
    cleanupTemp(t); delete g.__unitApplies; delete g.__unitUids; delete g.__unitDisposals;
  }
});

test("assembleBackend：config 热更新走 cordis fiber.update（保持 fiber uid、效果重放、路由仍可用）", async () => {
  const g = globalThis;
  g.__unitApplies = 0; g.__unitUids = []; g.__unitDisposals = 0;
  const t = await assembleTemp(
    [{ target: "modules/unit-probe", enabled: true, config: { v: 1 } }],
    [["unit-probe", slowProbeSrc()]]
  );
  try {
    const id = "unit-probe";
    const r1 = await t.result.ctx.assembly.setConfig(id, { v: 2 });
    assert.strictEqual(r1.ok, true);
    assert.strictEqual(g.__unitApplies, 2, "fiber.update 应以新 config 重新 apply 一次");
    assert.strictEqual(g.__unitUids[0], g.__unitUids[1], "fiber.update 保持 fiber 身份（uid 不变）");
    assert.strictEqual(g.__unitDisposals, 1, "旧效果被回收");
    const r = dispatch(t.app, "GET", "/__unit_cfg");
    assert.deepStrictEqual(JSON.parse(r.res.body()), { v: 2 });
    const status = t.result.ctx.assembly.status().backend[0];
    assert.strictEqual(status.mounted, true);
    assert.deepStrictEqual(status.config, { v: 2 });
    // 还原
    await t.result.ctx.assembly.setConfig(id, { v: 1 });
    assert.deepStrictEqual(JSON.parse(dispatch(t.app, "GET", "/__unit_cfg").res.body()), { v: 1 });
  } finally {
    cleanupTemp(t); delete g.__unitApplies; delete g.__unitUids; delete g.__unitDisposals;
  }
});

test("assembleBackend：插件 Config schema 经 cordis 校验/归一化；非法 config 更新被拒且旧值仍生效", async () => {
  const src = [
    "const Config = {",
    "  '~standard': {",
    "    version: 1, vendor: 'unit',",
    "    validate(v) {",
    "      const n = Number(v && v.v);",
    "      if (!Number.isFinite(n)) return { issues: [{ message: 'v 必须为数字' }] };",
    "      return { value: { v: n } };",
    "    },",
    "  },",
    "};",
    "module.exports = {",
    "  name: 'unit-probe-config',",
    "  inject: ['server'],",
    "  Config,",
    "  apply(ctx, config) {",
    "    ctx.server.route((app) => app.get('/unit-probe-config', (req, res) => {",
    "      res.json({ v: config.v, type: typeof config.v });",
    "    }));",
    "  },",
    "};",
  ].join("\n");
  const t = await assembleTemp(
    [{ target: "modules/unit-probe-config", enabled: true, config: { v: "5" } }],
    [["unit-probe-config", src]]
  );
  try {
    assert.strictEqual(t.result.errors.length, 0, t.result.errors.map((e) => e.message).join(";"));
    let r = dispatch(t.app, "GET", "/unit-probe-config");
    assert.deepStrictEqual(JSON.parse(r.res.body()), { v: 5, type: "number" }, "初始 config 应被 Config 归一化");
    const upd = await t.result.ctx.assembly.setConfig("unit-probe-config", { v: "7" });
    assert.strictEqual(upd.ok, true, JSON.stringify(upd));
    r = dispatch(t.app, "GET", "/unit-probe-config");
    assert.deepStrictEqual(JSON.parse(r.res.body()), { v: 7, type: "number" });
    const bad = await t.result.ctx.assembly.setConfig("unit-probe-config", { v: "abc" });
    assert.strictEqual(bad.ok, false);
    assert.ok(/invalid config|v 必须为数字/.test(bad.error), bad.error);
    r = dispatch(t.app, "GET", "/unit-probe-config");
    assert.deepStrictEqual(JSON.parse(r.res.body()), { v: 7, type: "number" }, "非法更新不应破坏旧配置");
  } finally {
    cleanupTemp(t);
  }
});

test("assembleBackend：reload 逐出缓存重建 fiber；toggle 禁用 404 / 启用还原；投影序不变", async () => {
  const g = globalThis;
  g.__unitApplies = 0; g.__unitUids = []; g.__unitDisposals = 0;
  const t = await assembleTemp(
    [{ target: "modules/unit-probe", enabled: true }],
    [["unit-probe", slowProbeSrc()]]
  );
  try {
    const ctx = t.result.ctx;
    const id = "unit-probe";
    const rl = await ctx.assembly.reload(id);
    assert.strictEqual(rl.ok, true, JSON.stringify(rl));
    assert.strictEqual(g.__unitApplies, 2);
    assert.notStrictEqual(g.__unitUids[0], g.__unitUids[1], "reload = 新 fiber");

    const off = await ctx.assembly.toggle(id, false);
    assert.strictEqual(off.ok, true, JSON.stringify(off));
    assert.strictEqual(dispatch(t.app, "GET", "/__unit_cfg").res.statusCode, 404);
    assert.strictEqual(ctx.assembly.status().backend[0].mounted, false);

    const on = await ctx.assembly.toggle(id, true);
    assert.strictEqual(on.ok, true, JSON.stringify(on));
    assert.strictEqual(dispatch(t.app, "GET", "/__unit_cfg").res.statusCode, 200);
    assert.strictEqual(ctx.assembly.status().backend[0].mounted, true);
  } finally {
    cleanupTemp(t); delete g.__unitApplies; delete g.__unitUids; delete g.__unitDisposals;
  }
});

test("toggle 并发串行：off 排空期间 on 提交 → 串行执行，终态路由在且仅一个挂载", async () => {
  const g = globalThis;
  g.__unitApplies = 0; g.__unitUids = []; g.__unitDisposals = 0;
  const t = await assembleTemp(
    [{ target: "modules/unit-probe", enabled: true }],
    [["unit-probe", slowProbeSrc()]]
  );
  try {
    const ctx = t.result.ctx;
    const id = "unit-probe";
    g.__unitDisposals = 0;
    const slow = dispatch(t.app, "GET", "/unit-probe"); // 30ms 慢请求挂起
    const pOff = ctx.assembly.toggle(id, false);
    const pOn = ctx.assembly.toggle(id, true);
    await new Promise((r) => setTimeout(r, 5));
    assert.strictEqual(g.__unitDisposals, 0, "off 侧 drain 期间不得提前 dispose");
    const [rOff, rOn] = await Promise.all([pOff, pOn]);
    assert.strictEqual(rOff.ok, true, JSON.stringify(rOff));
    assert.strictEqual(rOn.ok, true, JSON.stringify(rOn));
    await new Promise((r) => setTimeout(r, 50)); // 新 handler 30ms
    assert.strictEqual(slow.res.statusCode, 200);
    const fresh = dispatch(t.app, "GET", "/unit-probe");
    await new Promise((r) => setTimeout(r, 50));
    assert.strictEqual(fresh.res.statusCode, 200, "终态路由必须可服务");
    assert.strictEqual(ctx.assembly.status().backend[0].mounted, true);
    assert.strictEqual(ctx.assembly.status().backend[0].enabled, true);
  } finally {
    cleanupTemp(t); delete g.__unitApplies; delete g.__unitUids; delete g.__unitDisposals;
  }
});

test("挂载失败清理：plugin.js 缺失 → reload 报错；scope 不残留永久 503（恢复 404）", async () => {
  const g = globalThis;
  g.__unitApplies = 0; g.__unitUids = []; g.__unitDisposals = 0;
  const t = await assembleTemp(
    [{ target: "modules/unit-probe", enabled: true }],
    [["unit-probe", slowProbeSrc()]]
  );
  try {
    const ctx = t.result.ctx;
    const id = "unit-probe";
    const dir = path.join(paths.modulesDir(), id);
    fs.rmSync(path.join(dir, "plugin.js"));
    await ctx.assembly.mountPlugin(id, null, { evict: true }).then(
      () => { throw new Error("应当失败"); },
      (e) => { assert.ok(/无 plugin\.js/.test(e.message), e.message); }
    );
    assert.strictEqual(dispatch(t.app, "GET", "/__unit_cfg").res.statusCode, 404);
    assert.strictEqual(ctx.assembly.status().backend[0].mounted, false);
  } finally {
    cleanupTemp(t); delete g.__unitApplies; delete g.__unitUids; delete g.__unitDisposals;
  }
});

test("inject 原生等待：boot 装配中依赖方先挂（PENDING）→ 后挂 provider 提供 ctx.provide 服务唤醒；无人提供则报错清理", async () => {
  const g = globalThis;
  g.__unitDynApplied = 0;
  const depSrc = [
    "const g = globalThis;",
    "module.exports = { name: 'unit-probe-dep', inject: ['__unit_dyn_svc', 'server'], apply(ctx) {",
    "  g.__unitDynApplied = (g.__unitDynApplied || 0) + 1;",
    "  ctx.server.route((app) => app.get('/__unit_dyn', (req, res) => res.json({ ok: 1 })));",
    "} };",
  ].join("\n");
  const provSrc = [
    "module.exports = { name: 'unit-probe-prov', apply(ctx) { ctx.provide('__unit_dyn_svc', { ok: 1 }); } };",
  ].join("\n");
  const t = await assembleTemp(
    [
      { target: "modules/unit-probe-dep", enabled: true },
      { target: "modules/unit-probe-prov", enabled: true },
    ],
    [["unit-probe-dep", depSrc], ["unit-probe-prov", provSrc]]
  );
  try {
    assert.strictEqual(t.result.errors.length, 0, t.result.errors.map((e) => e.message).join(";"));
    await new Promise((r) => setTimeout(r, 10));
    assert.strictEqual(g.__unitDynApplied, 1, "依赖方应先 PENDING、provider 挂载后自动唤醒 apply");
    assert.strictEqual(dispatch(t.app, "GET", "/__unit_dyn").res.statusCode, 200);
  } finally {
    cleanupTemp(t); delete g.__unitDynApplied;
  }

  // 无人提供：boot 收尾发现仍 PENDING → 记错、不挂载、不残留
  const g2 = globalThis;
  g2.__unitOrphanApplied = 0;
  const orphanSrc = [
    "const g = globalThis;",
    "module.exports = { name: 'unit-probe-orphan', inject: ['__unit_missing_svc'], apply() { g.__unitOrphanApplied += 1; } };",
  ].join("\n");
  const t2 = await assembleTemp(
    [{ target: "modules/unit-probe-orphan", enabled: true }],
    [["unit-probe-orphan", orphanSrc]]
  );
  try {
    assert.strictEqual(t2.result.errors.length, 1);
    assert.ok(/inject 引用未提供的服务/.test(t2.result.errors[0].message), t2.result.errors[0].message);
    assert.strictEqual(t2.result.ctx.assembly.status().backend[0].mounted, false);
    assert.strictEqual(t2.result.ctx.assembly.status().backend[0].error !== null, true);
    assert.strictEqual(g2.__unitOrphanApplied, 0);
  } finally {
    cleanupTemp(t2); delete g2.__unitOrphanApplied;
  }
});

if (require.main === module) {
  runTests("server/cordis/services/server.test.js").then((code) => process.exit(code));
}
module.exports = { runTests };
