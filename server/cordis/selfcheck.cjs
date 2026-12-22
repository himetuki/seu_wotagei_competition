/**
 * cordis 装配自检 v2 —— `node server.js --test-cordis` 与本文件独立运行共用的实现体。
 *
 * 用法：
 *   node server/cordis/selfcheck.cjs            # 全量清单模式
 *   node server/cordis/selfcheck.cjs --empty    # 空清单模式
 *   server.js 内：require 本文件 run() 后 process.exit(code)（C9：必须显式退出）
 *
 * 断言项（服务化改造后）：
 *   A1 装配零错误（errors 为空）
 *   A2 数据库定义与 P0 基线一致（ctx.db.definitions() 名称集合 == 硬编码基线 25 个）
 *   A3 ctx.modules.list() 单一来源（插件 registerPage）投影：id 顺序 == 既有 modules.json 顺序、
 *      七字段齐备；--empty 模式为空数组
 *   A4 探针插件：ctx.server.route 注册 → HTTP 200 → fiber.dispose() → 物理移除 404；
 *      ctx.db.define 登记可见 + 卸载后定义回收（数据行保留）；effect 清理生效
 *   A5 inject 交由 Cordis 原生语义：
 *      A5.1 依赖方先挂（inject 未提供的服务）→ 保持 PENDING 不阻塞；后挂 provider
 *           ctx.provide 后自动唤醒 apply 并可注册路由
 *      A5.2 管理面热挂注入不存在服务的插件 → 识别 PENDING、拒绝并清理（不再靠静态白名单）
 *   A6 manager 管理链路（经 manager 生产路由端到端）：
 *      GET /api/plugins 快照 → toggle drag 禁用（路由 404、页面注销）→ 启用还原（fiber 重挂、
 *      投影顺序不变）→ reload 走通 → config 写读往返（fiber.update 原生配置更新）→ 禁用自身被拒
 *   A6.9 请求排空（端到端）：300ms 慢 handler 探针 + 立即 reload → 在飞慢请求最终 200 完成、
 *      排空期新请求 503+Retry-After（HEAD 无体）、其他 scope 不受影响、重挂后新请求 200、
 *      toggle off 排空后 404
 *
 * cordis@4.0.0-rc.9 d.ts 核对结论（K1-K19，实测于本文件与探针脚本）：
 *   K1  new Context() 即根，无 start()；根 fiber 立即 ACTIVE
 *   K2  ctx.plugin(p, config) 返回 Fiber&PromiseLike；同一插件对象重复挂载叠加 fiber → loader 防双挂
 *   K3  ctx.provide(name, value) 存在（根 fiber effect，随根存活）
 *   K4  inject 缺失时 fiber PENDING；服务就绪 notify→refresh 自动 apply
 *   K5  ctx.effect(fn) 同步执行返回 disposer；卸载时逆序回收
 *   K6  卸载 = fiber.dispose()（async）；registry 在 runtime.fibers 空时删除
 *   K7  on/once/emit/parallel/serial/bail/waterfall 全可用
 *   K8  Config 为 StandardSchemaV1；未声明时 config 原样透传；校验失败抛 ValidationError
 *   K9  ctx.logger 内置（内核错误走其输出）
 *   K10 esbuild --format=cjs 打包通过
 *   K11 require 缓存逐出属 loader 职责（evictPluginCache 逐出插件目录内全部模块）
 *   K12 ctx.modules.list() 顺序 = 插件挂载顺序（= plugins.json 顺序，历史上与 modules.json 一致）
 *   K13 assembly 服务由装配器在挂载业务插件前 provide
 *   K14 热重装 = 排空 → await fiber.dispose → evictPluginCache → ctx.plugin 重挂
 *   K16 首见序墓碑：注销后重注册仍回原位置（ModulesService 内部保证）
 *   K17 注册序 = 匹配优先序；router.tailLayers 承载 404/错误兜底，热重挂层永远在其之前
 *   K18 Service 子类方法内 this.ctx = 调用方 ctx（traceable）：路由 scope/模块注册/DB 定义
 *       均可绑定调用方 fiber，ctx.effect 随调用方卸载自动回收
 *   K19 Service 子类 [Service.init] 可 async；ctx.plugin(ServiceClass) 会等待初始化完成
 *   K20 await ctx.plugin() 对 PENDING fiber 立即 resolve（state=0），需显式检测 PENDING 并处理
 */
const fs = require("fs");
const http = require("http");
const path = require("path");
const bodyParser = require("body-parser");
const { createApp } = require("../http");
const { serverLog } = require("../utils");
const paths = require("../paths.cjs");
const { assembleBackend, wrapPlugin } = require("./loader");
const { FiberState } = require("./kernel.cjs");

// A2 基线：10 内置 + 15 模块声明（P14 game-composer-layouts / 主题 theme-store /
// group-battle-final 已并入），共 25 个。
const BASELINE_DB_NAMES = [
  "winners", "settings", "statistics", "player1", "player2", "tricks",
  "tricks_for_group2", "musics_list", "musics_list_ex", "award",
  "battle-group1-process", "battle-group1-pre-process", "battle-group1-2-process",
  "battle-group2-process", "battle-group2-2-process", "drag-process", "drag-settings",
  "group-battle-process", "game_2_process", "game_2_settings", "movement_partys",
  "game_setting",
  "game-composer-layouts",
  "theme-store",
  "group-battle-final",
];

// A3 基线：页面插件挂载顺序 / ctx.modules.list() 投影 id 序列（与历史 modules.json 顺序一致）
const EXPECTED_PAGE_IDS = [
  "home", "select", "setting", "battle-group1", "battle-group1-2", "battle-group2",
  "battle-group2-2", "group-battle", "drag", "music-draw", "music-import", "performance",
  "rank", "ranking", "team-rank", "games", "moving-sth", "movement-teaching",
  "plugin-manager", "game-composer", "custom-stage", "theme-manager",
];

// 探针插件：route + db.define + modules + effect，全服务面覆盖
let probeCleaned = false;
function makeProbePlugin() {
  return {
    name: "__cordis_probe",
    inject: ["server", "db", "modules"],
    apply(ctx) {
      ctx.db.define([{ name: "__cordis_probe_db", defaultValue: { ok: true } }]);
      ctx.server.route((app) => {
        app.get("/__cordis_probe", (req, res) => res.json({ ok: 1 }));
      });
      ctx.modules.registerPage({ id: "__cordis_probe", name: "探针" });
      ctx.effect(() => () => {
        probeCleaned = true;
      });
    },
  };
}

// A5 动态服务探针：A 依赖 custom 服务先挂；B 后挂并提供 custom 服务唤醒 A
const DEP_A_SRC = [
  "const g = globalThis;",
  "module.exports = {",
  '  name: "cordis-dep-a",',
  '  inject: ["__cordis_dep_svc", "server"],',
  "  apply(ctx) {",
  "    g.__depApplied = (g.__depApplied || 0) + 1;",
  "    ctx.server.route((app) => {",
  '      app.get("/cordis-dep-a", (req, res) => res.json({ ok: 1 }));',
  "    });",
  "  },",
  "};",
].join("\n");
const DEP_B_SRC = [
  "module.exports = {",
  '  name: "cordis-dep-b",',
  "  apply(ctx) {",
  '    ctx.provide("__cordis_dep_svc", { ok: 1 });',
  "  },",
  "};",
].join("\n");
const DEP_C_SRC = [
  "module.exports = {",
  '  name: "cordis-dep-c",',
  '  inject: ["serverr"],',
  "  apply() {},",
  "};",
].join("\n");

// A6.9 排空探针源码（运行时写入 modules/cordis-drain-probe/plugin.js，测毕删除）：
// 300ms 慢 handler + 挂载代数/在飞/卸载计数（globalThis 跨 require.cache 逐出存活）
const DRAIN_PROBE_SRC = [
  "const g = globalThis;",
  "module.exports = {",
  '  name: "cordis-drain-probe",',
  '  inject: ["server"],',
  "  apply(ctx) {",
  "    g.__drainProbeGen = (g.__drainProbeGen || 0) + 1;",
  "    const gen = g.__drainProbeGen;",
  "    ctx.server.route((app) => {",
  '      app.get("/cordis-drain-probe", (req, res) => {',
  "      g.__drainProbeActive = (g.__drainProbeActive || 0) + 1;",
  "      setTimeout(() => {",
  "        g.__drainProbeActive -= 1;",
  '        res.json({ ok: 1, gen });',
  "      }, 300);",
  "      });",
  "    });",
  "    ctx.effect(() => () => { g.__drainProbeDisposals = (g.__drainProbeDisposals || 0) + 1; });",
  "  },",
  "};",
].join("\n");

function assert(name, cond, detail) {
  if (!cond) {
    console.error(`  FAIL ${name}${detail ? " — " + detail : ""}`);
    failures.push(name);
  } else {
    console.log(`  PASS ${name}`);
  }
}
const failures = [];

function httpGet(port, pathName) {
  return new Promise((resolve, reject) => {
    http.get({ host: "127.0.0.1", port, path: pathName }, (res) => {
      res.resume();
      res.on("end", () => resolve(res.statusCode));
    }).on("error", reject);
  });
}

// 带 JSON body 的请求，返回 { status, headers, body, text }
function requestJson(port, method, pathName, body) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? null : JSON.stringify(body);
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        path: pathName,
        method,
        headers: payload
          ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) }
          : {},
      },
      (res) => {
        let text = "";
        res.setEncoding("utf8");
        res.on("data", (c) => (text += c));
        res.on("end", () => {
          let parsed = null;
          try { parsed = JSON.parse(text); } catch (e) { /* 非 JSON 响应 */ }
          resolve({ status: res.statusCode, headers: res.headers, body: parsed, text });
        });
      }
    );
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

function requestHead(port, pathName) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, path: pathName, method: "HEAD" }, (res) => {
      let text = "";
      res.setEncoding("utf8");
      res.on("data", (c) => (text += c));
      res.on("end", () => resolve({ status: res.statusCode, body: text }));
    });
    req.on("error", reject);
    req.end();
  });
}

const httpJson = (port, pathName) => requestJson(port, "GET", pathName);
const httpPost = (port, pathName, body) => requestJson(port, "POST", pathName, body === undefined ? {} : body);

// 工作区临时目录（遵守“临时文件只落工作区”约定；不写系统 %TEMP%）
function workTmpDir() {
  const dir = path.join(paths.resolvePaths().appRoot, ".tmp");
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

async function run(options = {}) {
  const empty = !!options.empty;
  console.log(`=== cordis selfcheck v2（${empty ? "空清单" : "全量清单"}模式）===`);

  const app = createApp();
  // A6 需要经 manager 生产路由 POST JSON（bodyParser 与 server.js 同款，必须先于
  // assembleBackend 注册 —— 插件路由在装配期就进入 router 层序）
  app.use(bodyParser.json());
  const tmpDir = workTmpDir();
  const deps = { app, serverLog };
  // 清单写盘一律改道工作区 .tmp 临时副本，A6 的 toggle/config 持久化不落真实清单
  if (empty) {
    deps.pluginsPath = path.join(tmpDir, "plugins.selfcheck-empty.json");
    fs.writeFileSync(deps.pluginsPath, JSON.stringify({
      provider: { server: "y-router", db: "sqlite" },
      plugins: [],
    }));
  } else {
    try {
      deps.pluginsPath = path.join(tmpDir, "plugins.selfcheck.json");
      fs.writeFileSync(
        deps.pluginsPath,
        fs.readFileSync(paths.backendManifestPath(), "utf8")
      );
    } catch (e) {
      deps.pluginsPath = null; // 真实清单读取失败 → 维持旧行为（写真实文件）
    }
  }

  // ---- A1 装配零错误 ----
  const result = await assembleBackend(deps);
  const ctx = result.ctx;
  assert("A1 装配零错误", result.errors.length === 0,
    result.errors.map((e) => e.message).join("; "));

  // ---- A2 数据库定义与基线一致（ctx.db.definitions 单一来源）----
  const defNames = ctx.db.definitions().map((d) => d.name).sort();
  if (empty) {
    assert("A2-empty 仅内置库（模块定义 0）", defNames.length === 10 && result.legacy.length === 0,
      `defs=${defNames.length}, legacy=${result.legacy.length}`);
  } else {
    const expected = [...BASELINE_DB_NAMES].sort();
    const missing = expected.filter((n) => !defNames.includes(n));
    const extra = defNames.filter((n) => !expected.includes(n) && !n.startsWith("__cordis_probe"));
    assert("A2 数据库定义 == 基线 25 个", missing.length === 0 && extra.length === 0,
      `缺: ${missing} 多: ${extra}`);
  }
  assert("A2b 数据库引擎已由装配器初始化", !!(ctx.db.manager && ctx.db.manager.engine && ctx.db.ready));

  // ---- A3 /api/modules 投影（单一来源 = 插件 registerPage）----
  const modulesList = ctx.modules.list();
  if (empty) {
    assert("A3-empty 页面注册为空", modulesList.length === 0, JSON.stringify(modulesList));
  } else {
    const ids = modulesList.map((m) => m.id);
    const expected = EXPECTED_PAGE_IDS.filter((id) => result.migrated.includes(id));
    const shapeOk = modulesList.every((m) =>
      typeof m.name === "string" && m.name.length > 0 &&
      typeof m.description === "string" && typeof m.icon === "string" &&
      Array.isArray(m.nav) && typeof m.order === "number" && m.route === `/m/${m.id}/`
    );
    assert("A3 ctx.modules.list() 页面序列 == 期望顺序且投影字段齐备",
      JSON.stringify(ids) === JSON.stringify(expected) && shapeOk,
      `ids=${ids.join(",")} expected=${expected.join(",")} shapeOk=${shapeOk}`);
  }

  // ---- A4 探针插件：经 loader 的生产包装路径挂载（scope 生命周期与 fiber 绑定）----
  const probe = makeProbePlugin();
  const wrapped = wrapPlugin(probe, "__cordis_probe");
  const fiber = await ctx.plugin(wrapped);
  const assertNames = ctx.db.definitions().map((d) => d.name);
  assert("A4.1 探针 ctx.db.define 登记可见（引擎已就绪 → 立即物化）",
    assertNames.includes("__cordis_probe_db") && ctx.db.exists("__cordis_probe_db"));

  const server = app.listen(0);
  const port = server.address().port;
  const before = await httpGet(port, "/__cordis_probe");
  assert("A4.2 探针路由可访问(200)", before === 200, `got ${before}`);

  await fiber.dispose();
  const after = await httpGet(port, "/__cordis_probe");
  assert("A4.3 dispose 后路由物理移除(404)", after === 404, `got ${after}`);

  assert("A4.4 探针 effect 清理生效（页面自动注销 + 定义回收，数据行保留）",
    ctx.modules.get("__cordis_probe") === null && probeCleaned &&
    !ctx.db.definitions().some((d) => d.name === "__cordis_probe_db"),
    `page=${JSON.stringify(ctx.modules.get("__cordis_probe"))} cleaned=${probeCleaned} defs=${ctx.db.definitions().map((d) => d.name).join(",")}`);

  // ---- A5 inject 交由 cordis 原生等待（无静态白名单）----
  if (!empty) {
    const modsDir = paths.modulesDir();
    const dirs = {
      a: path.join(modsDir, "cordis-dep-a"),
      b: path.join(modsDir, "cordis-dep-b"),
      c: path.join(modsDir, "cordis-dep-c"),
    };
    fs.mkdirSync(dirs.a, { recursive: true });
    fs.mkdirSync(dirs.b, { recursive: true });
    fs.mkdirSync(dirs.c, { recursive: true });
    fs.writeFileSync(path.join(dirs.a, "plugin.js"), DEP_A_SRC);
    fs.writeFileSync(path.join(dirs.b, "plugin.js"), DEP_B_SRC);
    fs.writeFileSync(path.join(dirs.c, "plugin.js"), DEP_C_SRC);
    const g = globalThis;
    g.__depApplied = 0;
    try {
      const fiberA = await ctx.assembly.mountPlugin("cordis-dep-a", null, { allowPending: true });
      assert("A5.1 先挂依赖方（服务未提供）→ PENDING 且不阻塞装配",
        fiberA.state === FiberState.PENDING && g.__depApplied === 0,
        `state=${fiberA.state} applied=${g.__depApplied}`);
      await ctx.assembly.mountPlugin("cordis-dep-b", null, { evict: true });
      await fiberA.await();
      const depStatus = await httpGet(port, "/cordis-dep-a");
      assert("A5.2 后挂 provider ctx.provide 服务 → 依赖方自动唤醒 apply 并注册路由(200)",
        fiberA.state === FiberState.ACTIVE && g.__depApplied === 1 && depStatus === 200,
        `state=${fiberA.state} applied=${g.__depApplied} http=${depStatus}`);
      let rejected = null;
      try {
        await ctx.assembly.mountPlugin("cordis-dep-c", null, { evict: true });
      } catch (e) {
        rejected = e;
      }
      assert("A5.3 热挂注入不存在服务的插件 → 识别 PENDING 拒绝挂载（无静态白名单）",
        !!rejected && /未提供|inject/.test(rejected.message),
        `rejected=${rejected && rejected.message}`);
      assert("A5.4 拒绝后无残留 fiber/路由", (await httpGet(port, "/cordis-dep-c")) === 404);
      await ctx.assembly.unmountPlugin("cordis-dep-a", { drain: "clear" });
      await ctx.assembly.unmountPlugin("cordis-dep-b", { drain: "clear" });
    } finally {
      for (const d of Object.values(dirs)) fs.rmSync(d, { recursive: true, force: true });
      delete g.__depApplied;
    }
  }

  // ---- A6 manager 管理链路（全量清单模式，经 manager 生产路由端到端）----
  if (!empty) {
    const snap = await httpJson(port, "/api/plugins");
    const backend = (snap.body && snap.body.backend) || [];
    const backendManifest = ctx.manifest.readBackend();
    const manifestCount = ctx.manifest.entriesOf(backendManifest).length;
    assert(`A6.1 GET /api/plugins 200，后端快照 == 清单条目 ${manifestCount} 条且 manager 已挂载`,
      snap.status === 200 && backend.length === manifestCount &&
      backend.some((b) => b.id === "plugin-manager" && b.enabled && b.mounted && b.kind === "plugin"),
      `status=${snap.status} backend=${backend.length} manifest=${manifestCount}`);
    assert("A6.1b 纯后端功能件 music-library 已挂载",
      backend.some((b) => b.id === "music-library" && b.enabled && b.mounted),
      `music-library=${JSON.stringify(backend.find((b) => b.id === "music-library") || null)}`);
    assert("A6.2 快照含前端条目（web/front.json 投影，label/group 由清单服务直出）",
      Array.isArray(snap.body.front) && snap.body.front.length > 0 &&
      snap.body.front.some((f) => f.id === "plugin-manager") &&
      snap.body.front.some((f) => f.id === "component-theme-neon" && f.group && f.group.name),
      `front=${snap.body.front && snap.body.front.length}`);

    const idsBefore = ctx.modules.list().map((m) => m.id);

    const t1 = await httpPost(port, "/api/plugins/drag/toggle", { enabled: false });
    const off = await httpGet(port, "/api/drag-process");
    assert("A6.3 toggle drag 禁用 → 其路由物理 404",
      t1.status === 200 && t1.body && t1.body.ok === true && off === 404,
      `toggle=${t1.status}/${t1.text} drag=${off}`);
    assert("A6.4 禁用后页面注册同步移除 drag",
      !ctx.modules.list().some((m) => m.id === "drag"));

    const t2 = await httpPost(port, "/api/plugins/drag/toggle", { enabled: true });
    const on = await httpGet(port, "/api/drag-process");
    const idsAfter = ctx.modules.list().map((m) => m.id);
    const snapOn = await httpJson(port, "/api/plugins");
    const dragOn = ((snapOn.body || {}).backend || []).find((b) => b.id === "drag") || {};
    assert("A6.5 toggle 还原启用 → 路由恢复、fiber 重新挂载、投影顺序不变",
      t2.status === 200 && t2.body && t2.body.ok === true && on === 200 &&
      dragOn.mounted === true && idsAfter.join(",") === idsBefore.join(","),
      `toggle=${t2.status} drag=${on} mounted=${dragOn.mounted} order=${idsAfter.join(",")}`);

    const rl = await httpPost(port, "/api/plugins/drag/reload");
    const on2 = await httpGet(port, "/api/drag-process");
    assert("A6.6 reload 走通（K11 逐出 + K2 先卸后挂）且路由仍物理存在",
      rl.status === 200 && rl.body && rl.body.ok === true && on2 === 200,
      `reload=${rl.status}/${rl.text} drag=${on2}`);

    const c0 = await httpJson(port, "/api/plugins/drag/config");
    const c1 = await httpPost(port, "/api/plugins/drag/config", { config: { __selfcheck: true } });
    const c2 = await httpJson(port, "/api/plugins/drag/config");
    const c3 = await httpPost(port, "/api/plugins/drag/config", { config: c0.body ? c0.body.config : null });
    const c4 = await httpJson(port, "/api/plugins/drag/config");
    const onAfterCfg = await httpGet(port, "/api/drag-process");
    assert("A6.7 config 写读往返（fiber.update 原生配置更新）并还原",
      c0.status === 200 && c1.status === 200 && c1.body && c1.body.ok === true &&
      c2.body && c2.body.config && c2.body.config.__selfcheck === true &&
      c3.status === 200 && c4.body &&
      JSON.stringify(c4.body.config) === JSON.stringify(c0.body.config) &&
      onAfterCfg === 200,
      `c1=${c1.status} c2=${JSON.stringify(c2.body)} c4=${JSON.stringify(c4.body)} route=${onAfterCfg}`);

    const selfOff = await httpPost(port, "/api/plugins/plugin-manager/toggle", { enabled: false });
    assert("A6.8 manager 自保护：禁用自身被拒（400）",
      selfOff.status === 400 && selfOff.body && selfOff.body.ok === false,
      `${selfOff.status}/${selfOff.text}`);
  }

  // ---- A6.9 请求排空（端到端铁证）----
  if (!empty) {
    const probeDir = path.join(paths.modulesDir(), "cordis-drain-probe");
    fs.mkdirSync(probeDir, { recursive: true });
    fs.writeFileSync(path.join(probeDir, "plugin.js"), DRAIN_PROBE_SRC);
    const g = globalThis;
    g.__drainProbeGen = 0;
    g.__drainProbeActive = 0;
    g.__drainProbeDisposals = 0;
    try {
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      await ctx.assembly.mountPlugin("cordis-drain-probe", null, { evict: true });
      const first = await requestJson(port, "GET", "/cordis-drain-probe");
      assert("A6.9.1 探针挂载：300ms 慢 handler 可服务(200, gen=1)",
        first.status === 200 && first.body && first.body.gen === 1,
        `${first.status} ${first.text}`);

      // 并发：慢请求（300ms）+ 立即 reload 该插件（排空 → 卸旧 → 重挂）
      const slowReq = requestJson(port, "GET", "/cordis-drain-probe");
      await sleep(50); // 慢请求已进入 handler
      const reloadP = ctx.assembly.mountPlugin("cordis-drain-probe", null, { evict: true });
      await sleep(20); // draining 已标记，dispose 等待在飞归零
      assert("A6.9.2 排空先于 dispose：在飞未归零不卸载",
        g.__drainProbeActive === 1 && g.__drainProbeDisposals === 0,
        `active=${g.__drainProbeActive} disposals=${g.__drainProbeDisposals}`);
      const blocked = await requestJson(port, "GET", "/cordis-drain-probe");
      assert("A6.9.3 排空期间新请求 503（错误 JSON + Retry-After:1）",
        blocked.status === 503 && blocked.body &&
        blocked.body.error === "plugin cordis-drain-probe is reloading" &&
        String((blocked.headers || {})["retry-after"]) === "1",
        `${blocked.status} ${blocked.text}`);
      const headBlocked = await requestHead(port, "/cordis-drain-probe");
      assert("A6.9.4 HEAD 排空期 503 无响应体",
        headBlocked.status === 503 && headBlocked.body === "",
        `${headBlocked.status} body=${JSON.stringify(headBlocked.body)}`);
      const core = await httpGet(port, "/api/plugins");
      assert("A6.9.5 排空仅限目标 scope：其他插件/核心路由不受影响", core === 200, `got ${core}`);

      await reloadP; // 在飞归零 → dispose → 重挂 → resumeScope
      const slow = await slowReq;
      assert("A6.9.6 在飞慢请求跨 reload 最终 200 完成（旧 handler 应答）",
        slow.status === 200 && slow.body && slow.body.gen === 1,
        `${slow.status} ${slow.text}`);
      const fresh = await requestJson(port, "GET", "/cordis-drain-probe");
      assert("A6.9.7 重挂后新请求 200（新 handler 生效）",
        fresh.status === 200 && fresh.body && fresh.body.gen === 2,
        `${fresh.status} ${fresh.text}`);

      // toggle off 场景：drain → dispose → 清标记 → 路由物理 404
      await ctx.assembly.unmountPlugin("cordis-drain-probe", { drain: "clear" });
      const gone = await httpGet(port, "/cordis-drain-probe");
      assert("A6.9.8 toggle off：drain 后路由物理移除(404)", gone === 404, `got ${gone}`);
    } finally {
      fs.rmSync(probeDir, { recursive: true, force: true });
      delete g.__drainProbeGen;
      delete g.__drainProbeActive;
      delete g.__drainProbeDisposals;
    }
  }

  server.close();

  console.log(failures.length === 0 ? "SELF-CHECK: ALL PASS" : `SELF-CHECK: ${failures.length} FAILED`);
  return failures.length === 0 ? 0 : 1;
}

if (require.main === module) {
  run({ empty: process.argv.includes("--empty") })
    .then((code) => process.exit(code))
    .catch((e) => {
      console.error("SELF-CHECK 异常:", e);
      process.exit(1);
    });
}

module.exports = { run };
