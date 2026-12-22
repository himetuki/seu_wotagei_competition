/**
 * 内置服务 ctx.db —— SQLite 文档库服务（Service 版）
 *
 * ctx.db = {
 *   get(name), init(name, defaultValue), sql(q, p), exists(name),
 *   define(defs),         // 登记文档定义 + 就绪后物化（docs 行 + lowdb 兼容对象）
 *   definitions(),        // 内置 + 已登记模块定义（同名后注册覆盖内置）
 *   initialize(),         // 引擎创建 + 全部定义物化 + JSON→SQLite 一次迁移（幂等）
 *   ready,                // 引擎/定义物化是否完成
 *   onReady(fn),          // 就绪回调（已就绪立即执行；回调可返回 cleanup，随调用方 fiber 回收）
 *   manager,              // 底层 dbManager（测试/命令行 --test 用）
 * }
 *
 * 解耦要点（对照旧实现）：
 *  - 定义注册表归服务实例所有（不再有 database.js 的全局 moduleDatabases 数组 +
 *    registerModuleDatabases 桥接）；
 *  - define 归属调用方插件 fiber：卸载时注销该插件登记的定义（数据行保留在 SQLite，
 *    插件重新启用时重新登记；内置库定义始终保留）；
 *  - define 只有一条实现路径：登记 → 若引擎已就绪立即物化；未就绪由 initialize() 统一
 *    遍历物化。装配器不再手写“先装配后初始化”的时序特判，需要启动期库操作的插件用
 *    ctx.db.onReady(fn) 表达依赖。
 *  - 具体引擎创建/迁移/兼容层由 server/database.js 经 deps 注入（kernel 不 require 项目模块）。
 */
const { Service } = require("cordis");

class DbService extends Service {
  constructor(ctx, deps) {
    super(ctx, "db");
    this._deps = deps || {};
    this._state = {
      defs: new Map(), // name -> { def, owner }
      ready: false,
      initializing: null,
      waiters: [],
    };
  }

  get manager() {
    return this._deps.manager;
  }

  get ready() {
    return this._state.ready;
  }

  get(name) {
    return this._deps.manager.get(name);
  }

  init(name, defaultValue) {
    return this._deps.manager.init(name, defaultValue);
  }

  exists(name) {
    return this._deps.manager.exists(name);
  }

  sql(query, params = []) {
    return this._deps.manager.sql(query, params);
  }

  define(defs) {
    if (!Array.isArray(defs) || defs.length === 0) return;
    const state = this._state;
    const callerCtx = this.ctx;
    const callerFiber = callerCtx && callerCtx.fiber;
    const added = [];
    for (const d of defs) {
      if (!d || !d.name) continue;
      state.defs.set(d.name, { def: d, owner: callerFiber || null });
      added.push(d);
    }
    if (!added.length) return;
    if (callerFiber && callerFiber.uid !== 0) {
      callerCtx.effect(() => () => {
        for (const d of added) {
          const entry = state.defs.get(d.name);
          if (entry && entry.owner === callerFiber) state.defs.delete(d.name);
        }
      }, "db.define");
    }
    if (state.ready) {
      for (const d of added) this._deps.materialize(this._deps.manager, d);
    }
  }

  definitions() {
    const map = new Map();
    for (const d of this._deps.builtins || []) if (d && d.name) map.set(d.name, d);
    for (const [, entry] of this._state.defs) map.set(entry.def.name, entry.def);
    return [...map.values()];
  }

  initialize() {
    const state = this._state;
    if (state.ready) return Promise.resolve(true);
    if (state.initializing) return state.initializing;
    state.initializing = (async () => {
      try {
        await this._deps.open(this._deps.manager, this.definitions());
        state.ready = true;
      } finally {
        state.initializing = null;
      }
      const waiters = state.waiters.splice(0);
      for (const w of waiters) {
        try {
          const cleanup = w.fn();
          if (typeof cleanup === "function" && w.ctx && w.ctx.fiber && w.ctx.fiber.uid !== null) {
            w.ctx.effect(() => cleanup, "db.onReady");
          }
        } catch (e) {
          const log = this._deps.serverLog || console.error;
          log(`[db] onReady 回调执行失败: ${e.message}`, "error");
        }
      }
      return true;
    })();
    return state.initializing;
  }

  onReady(fn) {
    if (typeof fn !== "function") return;
    const state = this._state;
    const callerCtx = this.ctx;
    if (state.ready) {
      const cleanup = fn();
      if (typeof cleanup === "function" && callerCtx && callerCtx.fiber && callerCtx.fiber.uid !== null) {
        callerCtx.effect(() => cleanup, "db.onReady");
      }
      return;
    }
    const entry = { fn, ctx: callerCtx };
    state.waiters.push(entry);
    const fiber = callerCtx && callerCtx.fiber;
    if (fiber && fiber.uid !== 0) {
      callerCtx.effect(() => () => {
        const i = state.waiters.indexOf(entry);
        if (i >= 0) state.waiters.splice(i, 1);
      }, "db.onReady");
    }
  }
}

function installDb(ctx, deps) {
  return new DbService(ctx, deps);
}

module.exports = { installDb, DbService };
