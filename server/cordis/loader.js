/**
 * cordis 后端装配器 v2 —— 普通 CJS 文件，不进 kernel bundle
 *
 * 需要动态 require 模块 plugin.js / 读写文件 / 访问 database 与 utils，
 * 因此留在 bundle 外；经 require("./kernel.cjs") 使用打包后的 cordis 内核与内核服务类。
 *
 * 相比 v1 的解耦变化：
 *  - 删除模块级 `runtime` 单例：装配状态（fibers/errors/串行链）全部归 BackendSupervisor 实例；
 *  - 删除 `KNOWN_SERVICES` / `unknownInjects` / `providedByEntries` 静态白名单：服务依赖交由
 *    Cordis 原生 inject 等待（先挂的依赖方 PENDING，后挂的 provider 自动唤醒；装配收尾仍
 *    PENDING 才记错并回收），插件可用 ctx.provide / Service 提供新服务；
 *  - 删除 `__enterScope/__exitScope` + currentScope 单变量：路由 scope 由 ctx.server 从调用方
 *    fiber 推导（包装插件的 apply 开头只调用一次 ctx.server.__bindScope("plugin:<id>")）；
 *  - 删除 legacy 分类与 modules.json 双源投影：页面元数据唯一来源 = 插件 apply 内
 *    ctx.modules.registerPage（顺序 = 插件挂载顺序，与历史 /api/modules 输出一致）；
 *  - 删除 preserveProjectionOrder / relocateScopeLayers / baseLayerCount：
 *    顺序由 ModulesService 的首见序墓碑保证，404/错误兜底由 router.tailLayers 保证永远在尾部；
 *  - config 热更新使用 Cordis 原生 fiber.update(config)（保持 fiber 身份、效果自动重放），
 *    不再“卸载 → 逐次缓存 → 重挂”；reload（真实文件热替换）仍走逐出缓存 + 重挂；
 *  - DB 初始化由装配器在本模块挂载完成后调用 ctx.db.initialize()（定义由 DbService 持有），
 *    启动时序语义内聚在服务契约内，server.js 不再手写 initializeAllDatabases 步骤。
 *
 * assembleBackend(deps) -> Promise<{ ctx, supervisor, migrated, legacy, disabled, errors }>
 *   deps = { app, dbManager?, serverLog?, pluginsPath? }
 *   pluginsPath：装配清单写盘/读取改道（selfcheck 用临时副本，不触碰真实清单）。
 */
const fs = require("fs");
const path = require("path");
const {
  joinPath,
  APP_ROOT,
  dataDir,
  serverLog: defaultServerLog,
  safeJoin,
  safeBasename,
  assertSafeId,
} = require("../utils");
const paths = require("../paths.cjs");
const database = require("../database");
const multer = require("multer");
const multerVersion = require("multer/package.json").version;
const { createBackendRoot, Service, FiberState } = require("./kernel.cjs");

const MODULE_ID_RE = /^[a-z0-9][a-z0-9-]*$/;

// 条目 target "modules/<id>"（或纯字符串条目）→ id；非法 → null
function entryIdOf(entry) {
  const target = typeof entry === "string" ? entry : entry && entry.target;
  return typeof target === "string" ? target.replace(/^modules\//, "") : null;
}

// 模块 id 白名单校验：id 来自装配清单（文件），而插件层在便携形态下是可写目录，
// 故在拼路径/require 之前一律断言其为安全 slug——id 含 ".."、"/" 等会逃出模块根。
function assertId(id) {
  if (typeof id !== "string" || !MODULE_ID_RE.test(id)) {
    throw new Error(`[cordis] 非法模块 id: ${JSON.stringify(id)}（仅允许小写字母/数字/连字符）`);
  }
  return id;
}

function pluginFileOf(id, modulesDir) {
  return joinPath(modulesDir || paths.modulesDir(), assertId(id), "plugin.js");
}

// 模块是否已提供后端插件（真实磁盘探测）
function hasPluginFile(id, modulesDir) {
  return fs.existsSync(pluginFileOf(id, modulesDir));
}

// 加载插件导出（直接 require 磁盘路径）
function loadPluginExport(id, modulesDir) {
  const p = pluginFileOf(id, modulesDir);
  if (!fs.existsSync(p)) {
    throw new Error(`插件 ${id} 无 plugin.js（${p}）`);
  }
  return require(p);
}

// K11：重挂前逐出 require 缓存（dev 与便携皆为真实文件，逐出后重读即新代码）。
// 逐出范围 = 该插件目录内的全部模块（plugin.js 的兄弟模块如 music-library 的
// ./scanner、./routes 同享 require.cache，只逐出主文件会让“热重载成功”后仍跑旧代码）。
function evictPluginCache(id, modulesDir) {
  try {
    const pluginDir = path.dirname(pluginFileOf(id, modulesDir));
    for (const key of Object.keys(require.cache)) {
      if (!path.isAbsolute(key)) continue;
      let rel;
      try {
        rel = path.relative(pluginDir, key);
      } catch (e) {
        continue;
      }
      if (rel === "" || rel === ".." || rel.startsWith(".." + path.sep) || path.isAbsolute(rel)) {
        continue;
      }
      delete require.cache[key];
    }
  } catch (e) { /* 目录推导失败 → 无需逐出 */ }
}

// 合并 inject：包装插件自身也需要 server 服务来绑定路由 scope。
// 兼容 cordis 的数组与对象两种 inject 形式。
function mergeInject(inject) {
  if (Array.isArray(inject)) return [...new Set([...inject, "server"])];
  if (inject && typeof inject === "object") {
    return { ...inject, server: inject.server === undefined ? null : inject.server };
  }
  return ["server"];
}

/**
 * 包装插件：
 *   - 在 apply 开头把本 fiber 绑定到稳定 scope 名 "plugin:<id>"（ctx.server.__bindScope）；
 *   - 透传 name/inject/Config/provide/intercept；
 *   - 支持对象插件（apply）与函数插件两种形态。
 */
function wrapPlugin(exported, id) {
  const isFunction = typeof exported === "function";
  const source = exported || {};
  const applyFn = isFunction ? exported : source.apply;
  if (typeof applyFn !== "function") {
    throw new Error(`插件 ${id} 缺少 apply 函数`);
  }
  const scopeName = `plugin:${id}`;
  return {
    name: source.name || id,
    inject: mergeInject(source.inject),
    Config: source.Config,
    provide: source.provide,
    intercept: source.intercept,
    apply(ctx, config) {
      ctx.server.__bindScope(scopeName);
      return applyFn.call(isFunction ? undefined : source, ctx, config);
    },
  };
}

class BackendSupervisor {
  constructor({ ctx, serverLog }) {
    this.ctx = ctx;
    this.serverLog = serverLog || defaultServerLog;
    this.fibers = new Map(); // plugin id -> fiber（防双挂载的单一事实源）
    this.errors = new Map(); // plugin id -> 最近一次挂载/操作错误
    this.ops = new Map(); // per-id 操作串行链（防并发 toggle/reload/config 交错）
  }

  scopeName(id) {
    return `plugin:${id}`;
  }

  serialized(id, run) {
    const next = (this.ops.get(id) || Promise.resolve()).catch(() => {}).then(run);
    this.ops.set(id, next);
    return next;
  }

  entryOf(id) {
    const raw = this.ctx.manifest.readBackend();
    const entries = this.ctx.manifest.entriesOf(raw);
    const entry = entries.find((e) => entryIdOf(e) === id);
    return entry || null;
  }

  // 卸载插件：排空（可选）后 await fiber.dispose()；scope 路由由 fiber effect 物理移除。
  // opts.drain: "clear"（disable，排空后清标记 → 后续 404）/ "keep"（reload/config，保持
  // draining 直到重挂完成 resumeScope）/ 缺省（boot 路径直接 dispose）。
  async unmountPlugin(id, opts = {}) {
    const fiber = this.fibers.get(id);
    this.fibers.delete(id);
    if (!fiber) return;
    if (!opts.drain) {
      await fiber.dispose();
      return;
    }
    const scope = this.scopeName(id);
    const drained = await this.ctx.server.drainScope(scope);
    if (drained.forced) {
      this.serverLog(
        `[cordis] 插件 ${id} 排空超时(${drained.timeoutMs}ms)，强制继续卸载（在飞请求可能失败）`,
        "warn"
      );
    }
    await fiber.dispose();
    if (opts.drain === "clear") this.ctx.server.resumeScope(scope);
  }

  // 挂载插件（生产包装路径）。
  //   opts.evict        重挂场景先排空旧 fiber、逐出 require 缓存，并在 finally 中 resumeScope；
  //   opts.allowPending boot 装配允许 fiber 暂时 PENDING（等待清单后方 provider 提供服务），
  //                     收尾由 assembleBackend 统一扫尾判定；管理面热挂默认不允许。
  async mountPlugin(id, config, opts = {}) {
    const ctx = this.ctx;
    try {
      await this.unmountPlugin(id, opts.evict ? { drain: "keep" } : {});
      if (opts.evict) evictPluginCache(id);
      const exported = loadPluginExport(id);
      const wrapped = wrapPlugin(exported, id);
      const pending = ctx.plugin(wrapped, config);
      try {
        await pending;
      } catch (e) {
        try { await pending.dispose(); } catch (_) { /* 失败清理失败不掩盖原错误 */ }
        throw e;
      }
      if (!opts.allowPending && pending.state === FiberState.PENDING) {
        const waiting = Object.keys(pending.inject || {});
        try { await pending.dispose(); } catch (_) { /* 同上 */ }
        throw new Error(`插件 ${id} inject 的服务未提供: ${waiting.join(", ")}`);
      }
      this.fibers.set(id, pending);
      this.errors.delete(id);
      return pending;
    } finally {
      if (opts.evict) {
        try { ctx.server.resumeScope(this.scopeName(id)); } catch (_) { /* 根已失活 */ }
      }
    }
  }

  metaOf(id) {
    const page = this.ctx.modules.get(id);
    if (page) return { name: page.name, icon: page.icon || "puzzle" };
    return { name: id, icon: "puzzle" };
  }

  status() {
    const ctx = this.ctx;
    const backendRaw = ctx.manifest.readBackend();
    const frontRaw = ctx.manifest.readFront();
    const backendMeta = ctx.manifest.metaByTarget(backendRaw);
    const frontMeta = ctx.manifest.metaByTarget(frontRaw);
    const backend = ctx.manifest.entriesOf(backendRaw).map((e) => {
      const id = entryIdOf(e);
      const meta = this.metaOf(id);
      const item = {
        id,
        name: meta.name,
        icon: meta.icon,
        kind: "plugin",
        enabled: !(e && e.enabled === false),
        mounted: this.fibers.has(id),
        error: this.errors.get(id) || null,
        config: e && e.config !== undefined ? e.config : null,
      };
      if (backendMeta[id] && backendMeta[id].label) item.label = backendMeta[id].label;
      return item;
    });
    const front = ctx.manifest.entriesOf(frontRaw).map((e) => {
      const id = entryIdOf(e);
      const meta = this.metaOf(id);
      const item = {
        id,
        name: meta.name,
        icon: meta.icon,
        enabled: !(e && e.enabled === false),
        kind: e && typeof e === "object" && e.kind !== undefined ? e.kind : null,
      };
      if (frontMeta[id] && frontMeta[id].label) item.label = frontMeta[id].label;
      if (frontMeta[id] && frontMeta[id].group) item.group = frontMeta[id].group;
      return item;
    });
    return { backend, front };
  }

  async toggle(id, enabled) {
    const ctx = this.ctx;
    const mut = ctx.manifest.mutateBackend(id, (entry) => {
      entry.enabled = !!enabled;
    });
    if (!mut.ok) return { ok: false, error: mut.error };
    const entry = this.entryOf(id);
    try {
      return await this.serialized(id, async () => {
        if (enabled) {
          await this.mountPlugin(id, entry && entry.config, { evict: true });
        } else {
          await this.unmountPlugin(id, { drain: "clear" });
        }
        return { ok: true, persisted: mut.persisted };
      });
    } catch (e) {
      this.errors.set(id, e.message);
      this.serverLog(`[cordis] 插件 ${id} toggle 失败: ${e.message}`, "error");
      return { ok: false, error: e.message };
    }
  }

  async reload(id) {
    const entry = this.entryOf(id);
    if (!entry) return { ok: false, error: `清单中不存在插件 ${id}` };
    if (entry.enabled === false) return { ok: false, error: `插件 ${id} 已禁用，启用后再重载` };
    try {
      await this.serialized(id, () => this.mountPlugin(id, entry.config, { evict: true }));
      return { ok: true };
    } catch (e) {
      this.errors.set(id, e.message);
      this.serverLog(`[cordis] 插件 ${id} reload 失败: ${e.message}`, "error");
      return { ok: false, error: e.message };
    }
  }

  async setConfig(id, config) {
    const ctx = this.ctx;
    const mut = ctx.manifest.mutateBackend(id, (entry) => {
      if (config === undefined || config === null) delete entry.config;
      else entry.config = config;
    });
    if (!mut.ok) return { ok: false, error: mut.error };
    const entry = this.entryOf(id);
    if (!entry || entry.enabled === false) return { ok: true, persisted: mut.persisted };
    try {
      await this.serialized(id, async () => {
        const fiber = this.fibers.get(id);
        if (!fiber) {
          // 未挂载（如先前挂载失败）：走一次真实挂载
          await this.mountPlugin(id, entry.config, { evict: true });
          return;
        }
        // cordis 原生配置更新：保持 fiber 身份，旧效果回收后以新 config 重新 apply
        const scope = this.scopeName(id);
        const drained = await ctx.server.drainScope(scope);
        if (drained.forced) {
          this.serverLog(
            `[cordis] 插件 ${id} 排空超时(${drained.timeoutMs}ms)，强制继续配置更新`,
            "warn"
          );
        }
        try {
          fiber.update(entry.config);
          await fiber.await();
        } finally {
          ctx.server.resumeScope(scope);
        }
      });
      this.errors.delete(id);
      return { ok: true, persisted: mut.persisted };
    } catch (e) {
      this.errors.set(id, e.message);
      this.serverLog(`[cordis] 插件 ${id} setConfig 更新失败: ${e.message}`, "error");
      return { ok: false, error: e.message };
    }
  }

  async toggleFront(id, enabled) {
    // 前端清单单一文件，全部写入串行（专用键 "__front__"），防并发读改写互相覆盖
    return this.serialized("__front__", async () => {
      const mut = this.ctx.manifest.mutateFront(id, (entry) => {
        entry.enabled = !!enabled;
      });
      if (!mut.ok) return { ok: false, error: mut.error };
      // 前端插件生命周期 = 页面生命周期（kernel 按 front.json 决定是否 import），刷新后生效
      return { ok: true, persisted: mut.persisted, hint: "前端插件：刷新页面后生效" };
    });
  }
}

/**
 * 装配控制服务（Service 版）：state 归 supervisor 实例，不再依赖模块级 runtime。
 * 由 assembleBackend 在挂载任何业务插件之前安装到根 ctx（plugin-manager inject 依赖）。
 */
class AssemblyService extends Service {
  constructor(ctx, supervisor) {
    super(ctx, "assembly");
    this._supervisor = supervisor;
  }

  status() { return this._supervisor.status(); }
  toggle(id, enabled) { return this._supervisor.toggle(id, enabled); }
  reload(id) { return this._supervisor.reload(id); }
  setConfig(id, config) { return this._supervisor.setConfig(id, config); }
  toggleFront(id, enabled) { return this._supervisor.toggleFront(id, enabled); }
  mountPlugin(id, config, opts) { return this._supervisor.mountPlugin(id, config, opts); }
  unmountPlugin(id, opts) { return this._supervisor.unmountPlugin(id, opts); }
}

async function assembleBackend(deps) {
  const serverLog = deps.serverLog || defaultServerLog;
  const errors = [];
  const { ctx } = createBackendRoot({
    app: deps.app,
    dbManager: deps.dbManager || database.dbManager,
    database: deps.database || database,
    paths,
    safe: { safeJoin, safeBasename, assertSafeId },
    multer,
    multerVersion,
    joinPath,
    APP_ROOT,
    dataDir,
    serverLog,
    backendManifestPath: deps.pluginsPath || null,
  });

  // 1. 读装配清单；损坏/缺失 → 不挂载任何插件（记录错误，服务器仍可启动）。
  //    清单为“白名单”语义：未列出的模块 = 不挂载（/api/modules 与路由同步消失）。
  const rawManifest = ctx.manifest.readBackend();
  const entries = rawManifest && Array.isArray(rawManifest.plugins) ? rawManifest.plugins : null;
  if (!entries) {
    serverLog("[cordis] 装配清单读取失败或无 plugins 数组，跳过全部插件装配", "error");
  }

  // 2. 分类：enabled（有 plugin.js）/ disabled（enabled:false）/ 无 plugin.js 记错跳过。
  //    entry 可为字符串（纯 target）。重复 id 静默跳过（保持旧行为）。
  const planned = [];
  const disabled = [];
  const listed = new Set();
  for (const entry of entries || []) {
    const id = entryIdOf(entry);
    if (!id || listed.has(id)) continue;
    if (!MODULE_ID_RE.test(id)) {
      const err = new Error(`[cordis] 清单条目 id 非法（仅允许小写字母/数字/连字符）: ${JSON.stringify(id)}`);
      errors.push(err);
      serverLog(err.message, "error");
      continue;
    }
    listed.add(id);
    if (entry && entry.enabled === false) {
      disabled.push(id);
      continue;
    }
    if (!hasPluginFile(id)) {
      const err = new Error(`[cordis] 清单条目 ${id} 无 plugin.js（modules/${id}/plugin.js）`);
      errors.push(err);
      serverLog(err.message, "error");
      continue;
    }
    planned.push({ id, config: entry && entry.config });
  }

  // 3. 装配器 + assembly 服务（必须先于业务插件挂载：plugin-manager inject 依赖）
  const supervisor = new BackendSupervisor({ ctx, serverLog });
  new AssemblyService(ctx, supervisor);

  // 4. 顺序挂载（boot 阶段允许 PENDING：等清单后方 provider 提供服务后由 cordis 唤醒）
  const migrated = [];
  for (const { id, config } of planned) {
    migrated.push(id);
    try {
      await supervisor.mountPlugin(id, config, { allowPending: true });
    } catch (e) {
      serverLog(`[cordis] 插件 ${id} 挂载失败: ${e.message}`, "error");
      supervisor.errors.set(id, e.message);
      errors.push(e);
    }
  }

  // 4.5 等待被唤醒的依赖方完成装载（先 PENDING 后由 provider 提供服务的 fiber 会转入 LOADING），
  //     其 apply 期错误在此暴露为装配错误
  for (const [id, fiber] of [...supervisor.fibers.entries()]) {
    try {
      await fiber.await();
    } catch (e) {
      serverLog(`[cordis] 插件 ${id} 异步唤醒后挂载失败: ${e.message}`, "error");
      supervisor.errors.set(id, e.message);
      errors.push(e);
    }
  }

  // 5. PENDING 收尾：全部挂载后仍 PENDING 的 fiber = inject 了从未提供的服务
  for (const [id, fiber] of [...supervisor.fibers.entries()]) {
    if (fiber.state !== FiberState.PENDING) continue;
    const waiting = Object.keys(fiber.inject || {});
    const err = new Error(`[cordis] 插件 ${id} inject 引用未提供的服务: ${waiting.join(", ")}`);
    errors.push(err);
    supervisor.errors.set(id, err.message);
    serverLog(err.message, "error");
    supervisor.fibers.delete(id);
    try { await fiber.dispose(); } catch (_) { /* 清理失败不掩盖装配错误 */ }
  }

  // 6. 数据库初始化（引擎 + 全部已登记定义物化 + JSON→SQLite 一次迁移）；
  //    ctx.db.onReady 回调在此后触发（如 music-library 的启动扫描）。
  await ctx.db.initialize();

  serverLog(
    `[cordis] 装配完成: 迁移插件 ${migrated.length} 个, legacy 模块 0 个, 停用 ${disabled.length} 个, 错误 ${errors.length} 个`
  );
  return { ctx, supervisor, migrated, legacy: [], disabled, errors };
}

module.exports = {
  assembleBackend,
  wrapPlugin,
  BackendSupervisor,
  AssemblyService,
  entryIdOf,
  hasPluginFile,
  loadPluginExport,
  evictPluginCache,
};
