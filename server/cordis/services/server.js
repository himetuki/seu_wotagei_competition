/**
 * 内置服务 ctx.server —— HTTP 注册面（Service 版）
 *
 * ctx.server = {
 *   app,                                  // y-router createApp() 实例（bootstrap 注入，全局中间件/静态层已挂）
 *   route(cb),                            // cb(scope, { db, serverLog, dataDir })；scope = 调用方插件的路由注册面
 *   log(...args),
 *   sendFile(req, res, filePath),         // 路由级静态文件发送（缓存协商/304/ETag，返回是否成功）
 *   drainScope(name, opts), resumeScope(name), removeScope(name),
 * }
 *
 * 路由归属（解耦核心）：Service 方法内的 this.ctx 是**调用方插件 ctx**（cordis traceable 代理），
 * 因此 route() 直接从调用方 fiber 推导 scope，不再依赖 loader 的单变量 __enterScope 窗口：
 *   - loader 包装插件在 apply 开头调用 __bindScope("plugin:<id>") 绑定稳定 scope 名；
 *   - 未包装插件（直接 ctx.plugin）自动取 plugin:auto:<fiber.uid>；
 *   - 子插件沿父 fiber 继承最近绑定（父插件卸载时子路由随 scope 一并移除）。
 * 首次在该 fiber 注册路由时以 ctx.effect 挂清理：fiber.dispose → router.removeScope 物理移除。
 * 异步注册（定时器/回调里再调 ctx.server.route）同样归属发起调用的插件 fiber。
 */
const fs = require("fs");
const path = require("path");
const { Service } = require("cordis");

const MIME = {
  ".html": "text/html",
  ".css": "text/css",
  ".js": "application/javascript",
  ".mjs": "application/javascript",
  ".json": "application/json",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
};

// 调用方 ctx → 路由 scope 归属（root / 显式绑定 / 父级继承 / 自动 uid）。
// 返回 { name, ownerFiber, ownerCtx }：scope 的物理移除 effect 必须挂在 ownerFiber 上，
// 子插件继承父 scope 时卸载子插件不得移除父插件的路由层。
function resolveScope(callerCtx, state) {
  const fiber = callerCtx && callerCtx.fiber;
  if (!fiber) return { name: "root", ownerFiber: null, ownerCtx: null };
  if (fiber.uid === 0) return { name: "root", ownerFiber: null, ownerCtx: null };
  let cur = fiber;
  while (cur) {
    const bound = state.fiberScopes.get(cur);
    if (bound) return { name: bound, ownerFiber: cur, ownerCtx: cur.ctx };
    const parentFiber = cur.parent && cur.parent.fiber;
    if (!parentFiber || parentFiber === cur || parentFiber.uid === 0) break;
    cur = parentFiber;
  }
  return { name: `plugin:auto:${fiber.uid}`, ownerFiber: fiber, ownerCtx: callerCtx };
}

class ServerService extends Service {
  constructor(ctx, deps) {
    super(ctx, "server");
    this._deps = deps;
    this._state = {
      router: deps.app.__router, // y-router 实例：scope 物理移除/排空都挂在这里
      fiberScopes: new WeakMap(), // fiber -> 显式 scope 名
      effectBound: new WeakSet(), // 已挂 scope 清理 effect 的 scope 属主 fiber
      layerCleanupBound: new WeakSet(), // 已挂“仅移除自己 layer” effect 的继承方 fiber
    };
    this.app = deps.app;
    // 打包内置的第三方中间件（外置插件不能 require app 的 node_modules；由 loader 经 deps 注入）
    this.multer = deps.multer || null;
    this.multerVersion = deps.multerVersion || null;
  }

  route(cb) {
    if (typeof cb !== "function") {
      throw new Error("ctx.server.route(cb) 需要一个 (app, ctx) => void 回调");
    }
    const state = this._state;
    const callerCtx = this.ctx;
    const fiber = callerCtx && callerCtx.fiber;
    if (!fiber || fiber.uid === null) {
      throw new Error("ctx.server.route(cb) 不能在已卸载的插件上下文中注册路由");
    }
    const resolved = resolveScope(callerCtx, state);
    const scopeName = resolved.name;
    const scope = state.router.createScope(scopeName, fiber); // 注册面与 Express app 同面，layer 全部打 scope 标
    if (scopeName !== "root") {
      if (!state.effectBound.has(resolved.ownerFiber)) {
        state.effectBound.add(resolved.ownerFiber);
        resolved.ownerCtx.effect(() => () => {
          state.router.removeScope(scopeName);
          state.effectBound.delete(resolved.ownerFiber);
        }, "route-scope");
      }
      // 子插件继承父 scope：卸载子插件只移除它自己登记的层，父 scope 保持
      if (fiber !== resolved.ownerFiber && !state.layerCleanupBound.has(fiber)) {
        state.layerCleanupBound.add(fiber);
        callerCtx.effect(() => () => {
          state.router.removeOwnerLayers(fiber);
          state.layerCleanupBound.delete(fiber);
        }, "route-scope-layers");
      }
    }
    cb(scope, {
      db: this._deps.dbService,
      serverLog: this._deps.serverLog,
      dataDir: this._deps.dataDir,
    });
  }

  log(...args) {
    if (typeof this._deps.serverLog !== "function") return;
    // 兼容 log(msg, "warn"|"error") 的对齐级别写法；其余参数按空格拼接（旧语义）
    if (args.length === 2 && typeof args[0] === "string" && ["info", "warn", "error"].includes(args[1])) {
      this._deps.serverLog(args[0], args[1]);
      return;
    }
    this._deps.serverLog(args.map(String).join(" "));
  }

  /** 发送文件（no-cache + ETag/Last-Modified + If-None-Match→304）；失败返回 false */
  sendFile(req, res, filePath) {
    try {
      const content = fs.readFileSync(filePath);
      const stat = fs.statSync(filePath);
      const ext = path.extname(filePath).toLowerCase();
      res.type(MIME[ext] || "application/octet-stream");
      const etag = `W/"${content.length}-${Math.floor(stat.mtimeMs)}"`;
      res.set({
        "Cache-Control": "no-cache",
        ETag: etag,
        "Last-Modified": stat.mtime.toUTCString(),
      });
      if (req && req.headers["if-none-match"] === etag) {
        res.status(304).end();
        return true;
      }
      res.send(content);
      return true;
    } catch (e) {
      return false;
    }
  }

  // ---- 生命周期（供装配器/管理面使用） ----

  drainScope(name, opts) {
    return this._state.router.drainScope(name, opts);
  }

  resumeScope(name) {
    this._state.router.resumeScope(name);
  }

  removeScope(name) {
    this._state.router.removeScope(name);
  }

  // loader 的包装插件在 apply 开头调用（不在插件公共契约内）
  __bindScope(name) {
    const fiber = this.ctx && this.ctx.fiber;
    if (!fiber || fiber.uid === null) {
      throw new Error("ctx.server.__bindScope 不能在已卸载的插件上下文中调用");
    }
    this._state.fiberScopes.set(fiber, name);
  }
}

function installServer(ctx, deps) {
  return new ServerService(ctx, deps);
}

module.exports = { installServer, ServerService, resolveScope };
