/**
 * 内置服务 ctx.paths —— 路径/资源定位服务（Service 版，替代插件直接 require paths.cjs / utils.js）
 *
 * 插件不再按相对路径 require 项目文件（便携 bundle 形态下外置插件无法访问 server/），
 * 一律经 ctx.paths 取路径与安全拼装工具：
 *   ctx.paths.resolve()            → 当前 dev/portable 解析结果（每次读 env）
 *   ctx.paths.appRoot() / pluginsDir() / resourceDir() / jsonDir() / sqliteDir()
 *   ctx.paths.sqliteFile() / musicsDir() / modulesDir()
 *   ctx.paths.backendManifestPath() / frontManifestPath() / isPortable()
 *   ctx.paths.safeJoin(base, ...segs) / safeBasename(name) / assertSafeId(id) / joinPath(...)
 *
 * 具体解析规则仍由 server/paths.cjs 与 server/utils.js 提供（经 createBackendRoot 的 deps 注入），
 * 本服务只做 Cordis 服务化封装，保证 dev / portable 双模式与既有铁门用例逐字节一致。
 */
const { Service } = require("cordis");

class PathsService extends Service {
  constructor(ctx, deps) {
    super(ctx, "paths");
    this._deps = deps || {};
  }

  resolve() {
    return this._deps.paths.resolvePaths();
  }

  appRoot() { return this.resolve().appRoot; }
  pluginsDir() { return this.resolve().pluginsDir; }
  resourceDir() { return this.resolve().resourceDir; }
  jsonDir() { return this.resolve().jsonDir; }
  sqliteDir() { return this.resolve().sqliteDir; }
  sqliteFile() { return this.resolve().sqliteFile; }
  musicsDir() { return this.resolve().musicsDir; }
  modulesDir() { return this.resolve().modulesDir; }
  backendManifestPath() { return this.resolve().backendManifestPath; }
  frontManifestPath() { return this.resolve().frontManifestPath; }
  modulesManifestPath() { return this.resolve().modulesManifestPath; }
  isPortable() { return this.resolve().portable; }
  portable() { return this.isPortable(); }

  joinPath(...segments) {
    return this._deps.joinPath(...segments);
  }

  safeJoin(base, ...segments) {
    return this._deps.safe.safeJoin(base, ...segments);
  }

  safeBasename(name) {
    return this._deps.safe.safeBasename(name);
  }

  assertSafeId(id) {
    return this._deps.safe.assertSafeId(id);
  }
}

function installPaths(ctx, deps) {
  return new PathsService(ctx, deps);
}

module.exports = { installPaths, PathsService };
