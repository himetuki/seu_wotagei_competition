/**
 * cordis 后端内核打包入口（esbuild → server/cordis/kernel.cjs）
 *
 * 硬性约束：本文件与 services/ 只允许 require("cordis") 与 Node 内置模块（fs/path 等），
 * 零项目相对 require —— esbuild bundle 时不得内联 database.js / http 层 / loader 等任何
 * 项目设施。一切项目能力经 createBackendRoot(deps) 参数注入：
 *   deps = {
 *     app,                       // y-router createApp() 实例（app.__router 为 YRouter）
 *     dbManager,                 // server/database.js 的 dbManager
 *     database,                  // { databases, openDatabase, materializeDefinition }
 *     paths,                     // server/paths.cjs
 *     safe,                      // { safeJoin, safeBasename, assertSafeId }（server/utils.js）
 *     joinPath, serverLog, dataDir, backendManifestPath?
 *   }
 *
 * 服务清单（全部 Cordis Service 类，构造时自动 provide）：
 *   ctx.paths / ctx.manifest / ctx.modules / ctx.db / ctx.server
 *   （ctx.assembly 由 server/cordis/loader.js 的装配器在业务插件挂载前提供）
 *
 * cordis@4.0.0-rc.9 实测 API（K1-K17 见 selfcheck.cjs 头注释）：
 *   K1  new Context() 即根 Context，无需 start()；根 fiber 立即 ACTIVE
 *   K3  ctx.provide(name, value) 实现为根 fiber 上的 effect（随根存活，不随插件卸载）
 *   K5  ctx.effect(fn) 同步执行 fn，返回 disposer；插件卸载时按注册逆序回收
 *   K18 Service 子类方法内的 this.ctx 是调用方 ctx（traceable），ctx.effect 绑定调用方 fiber
 *   K19 Service 子类 [Service.init] 可为 async，ctx.plugin(ServiceClass) 会等待其完成
 */
const cordis = require("cordis");
const { Context } = cordis;
const { installServer } = require("./services/server");
const { installDb } = require("./services/db");
const { installModules } = require("./services/modules");
const { installPaths } = require("./services/paths");
const { installManifest } = require("./services/manifest");

/**
 * 创建后端根 Context 并装上内核服务。
 * 服务挂在根 fiber 上（进程生命周期），插件经 ctx.server / ctx.db / ctx.modules / ctx.paths /
 * ctx.manifest 访问；ctx.assembly 由 loader 的装配器补充。
 * 根 Context 不提供 dispose：cordis rc.9 中根 fiber.dispose() 语义是 restart 而非卸载，
 * 内核服务本就应与进程同寿；插件级回收由各插件自己 fiber 的 effect/dispose 承担。
 */
function createBackendRoot(deps) {
  const ctx = new Context();
  const pathsService = installPaths(ctx, deps);
  installManifest(ctx, { ...deps, pathsService });
  installModules(ctx, deps);
  const database = deps.database || {};
  const dbService = installDb(ctx, {
    manager: deps.dbManager,
    builtins: database.databases || [],
    open: database.openDatabase,
    materialize: database.materializeDefinition,
    serverLog: deps.serverLog,
  });
  installServer(ctx, { ...deps, dbService, pathsService });
  return { ctx };
}


module.exports = {
  createBackendRoot,
  Context,
  Service: cordis.Service,
  FiberState: cordis.FiberState,
};
