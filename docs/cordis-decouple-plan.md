# Y.Stage3 插件化解耦改造计划（Cordis 服务化）

> **已实施（历史设计记录）**：本次 Cordis 服务化/解耦改造已落地；当前架构与契约请以 [`../AGENTS.md`](../AGENTS.md)、[`cordis-architecture.md`](./cordis-architecture.md) 与代码为准。本文保留改造时的设计决定、阶段与不变式作历史参考（文中的测试数量、路由/环境等为改造当时口径）。

状态：已实施（历史设计记录，分支 `refactor/cordis-decouple`）
基线：改造启动时 19 个单测文件全绿、`node server.js --test-cordis` A1–A6.9 全绿、`node scripts/endpoint-diff.js --compare` 35/35 全绿；完成后单测为 24 个文件（server 13 + web 11），基线 35/35 不重录直绿。

## 目标

把“手写插件管理器 + 全局单例 + 共享路由”的状态机，收敛为 Cordis 原生语义下的服务化插件体系，同时守住行为基线：

1. **装配/清单/内核服务化**：`server` / `db` / `modules` / `paths` / `manifest` 均为 Cordis `Service` 类；`assembly` 为 loader 安装的 `Service`；移除 loader 模块级 `runtime` 单例与 `KNOWN_SERVICES` 硬编码白名单；插件实例状态归 `BackendSupervisor` 实例；配置更新走 Cordis `fiber.update()`（`Config` 校验 + restart），不再“卸载→逐出缓存→重挂”。
2. **HTTP 路由 scope 与卸载解耦**：路由归属 = 调用 `ctx.server.route()` 的插件 fiber（`Service` 的 `this.ctx` 即调用方 ctx），无全局 `currentScope`；路由 layer 随 fiber 卸载自动物理移除；已定义 scope 可被子插件继承；router 新增 tail 层（404/错误处理），移除 `relocateScopeLayers` / `baseLayerCount` 补丁。
3. **DB 服务化与时序去特判**：`ctx.db` 是 Service；定义注册表由服务持有（归属调用方 fiber，卸载时注销定义但保留持久化数据）；`define()` 统一走“登记 + 就绪时 materialize”单一通道；`ctx.db.initialize()` 由装配器调用并等待；`ctx.db.ready`/`onReady(fn)` 向插件暴露就绪语义；不再依赖 `registerModuleDatabases` 桥接与 `server.js` 手写时序。
4. **清理共享路由与 legacy 路径**：`api-routes` / `test-routes` / `module-routes` / `static-routes` 迁为纯后端功能插件（`core-data-api` / `core-test-api` / `core-module-gateway` / `core-static-routes`，只进 `server/plugins.json`）；删除 `server/routes/*` 路由实现、`module-loader.js`、`module-registry.cjs`、`modules/modules.json` 双源；页面元数据单一来源 = 插件 `ctx.modules.registerPage`；loader 移除 legacy 分类；插件不得 `require` 项目内 `server/` 文件，统一经注入服务（`ctx.paths` / `ctx.db` / `ctx.server` / `ctx.manifest`）。
5. **前端服务生命周期化**：`web/ui` / `web/api` / `web/state` 升为 Cordis `Service` 类；页面/组件注册绑定调用方 fiber，卸载自动注销并卸载当前渲染；新增 `unregisterComponent`；`assemblePage` 支持 `dispose()`；未知 inject 走 Cordis 原生等待 + PENDING 检测报错。

## 关键设计决定

### 服务清单（后端）

| 服务 | 归属 | 说明 |
|---|---|---|
| `ctx.server` | kernel `services/server.js` | `app`、`route(cb)`（scope = 调用方 fiber，回调 env `{ db, serverLog, dataDir }`）、`log`、`sendFile`、`drain/resume/removeScope`、`__bindScope(name)`（loader 包装插件用） |
| `ctx.db` | kernel `services/db.js` | `get/init/sql/exists/define/definitions/initialize/onReady/ready` |
| `ctx.modules` | kernel `services/modules.js` | `registerPage`（绑定调用方 fiber + 稳定首见顺序）、`unregister/get/list` |
| `ctx.paths` | kernel `services/paths.js` | 路径解析（dev/portable）+ `safeJoin/safeBasename/assertSafeId` |
| `ctx.manifest` | kernel `services/manifest.js` | plugins/front 清单读写（原子写、读改写、pluginsPath 改道）、`entryIdOf`、`metaByTarget` |
| `ctx.assembly` | loader 安装 `AssemblyService` | `status/toggle/reload/setConfig/toggleFront/mountPlugin/unmountPlugin`；状态归 `BackendSupervisor` 实例 |

路由 scope 命名：`plugin:<id>`（loader 包装插件经 `ctx.server.__bindScope` 绑定到该 fiber）；未包装插件按 `plugin:auto:<fiber.uid>`，沿父 fiber 继承最近绑定；root 为 `root`。scope layer 的清理通过调用方 fiber 的 `ctx.effect` 注册，fiber dispose 时 `router.removeScope`。

### 装配流程（`assembleBackend`）

1. 读清单（`deps.pluginsPath` 可改道）；非法/重复条目记录 errors。无 `plugin.js` 的条目 = error（不再有 legacy 全投影回退）。
2. `createBackendRoot(deps)`：创建 Context + `server/db/modules/paths/manifest` 服务（可注入 deps），不预投影 modules.json。
3. `new BackendSupervisor(...)` + `new AssemblyService(ctx, supervisor)`（先于业务插件）。
4. 顺序 `await supervisor.mountPlugin(id, config)`：包装插件绑定 scope；`await ctx.plugin(wrapped, config)`；PENDING fiber 收集错误并 dispose（Cordis 原生 inject 等待，支持后挂 provider 唤醒先挂依赖者；装配完扫尾仍 PENDING 才报错）。
5. 全部挂载后 `await ctx.db.initialize()`（引擎创建、内置 + 已登记定义物化、JSON→SQLite 一次迁移）；`ctx.db.onReady` 回调触发。
6. 返回 `{ ctx, supervisor, migrated, disabled, errors }`。

### 路由层序

`YRouter` 新增 `tailLayers` 与 `useTail(...)`；`setupRoutes` 只在 tail 注册 `handle404/handleErrors`。主层（共享/插件层）永远先于 tail，热重挂无需搬迁 layer。

### 前端

`UiService` 记录 page/component 的 owner fiber，`ctx.effect` 自动注销；`unregister(key)` 若为当前渲染则先 cleanup 再清空容器；`unregisterComponent(name)`；`dispose()` 卸载当前渲染。`ApiService`/`StateService` 保持既有方法。`assemblePage` 返回 `{ ctx, errors, dispose }`；对 PENDING fiber 报错并 dispose。`web/loader.mjs` 删除 `KNOWN_SERVICES/unknownInjects` 预校验（由 Cordis 原生 inject + PENDING 检测替代）。

## 阶段与验证

- 阶段 1 内核/装配/路由/DB：`node server/run-unit-tests.js`、`node server.js --test-cordis`、`node scripts/endpoint-diff.js --compare`、`npm run build:kernel`、`npm run build:server`。
- 阶段 2 前端（并行）：`node web/ui.test.js`、`node web/loader.test.js`、`npm run build:web`。
- 阶段 3 模块迁移 + 共享路由插件化 + 自包含：`endpoint-diff --compare`、`--test-cordis`、单测全绿。
- 阶段 4 文档与收尾：更新 AGENTS.md / docs；清理遗留引用；全量验证 + `npm run build` + portable 冒烟（如可行）。

## 不变式

- 35 条 HTTP 基线逐字节一致（`scripts/endpoint-baseline.json` 不重录）。
- SQLite 文档名/默认值与 `resource/json` 数据文件兼容；JSON→SQLite 一次性迁移保留。
- 安全防护：路径穿越、原型污染、原子写、清单/插件 id 校验、管理面自保护、静态白名单、SQLite 损坏隔离。
- 便携 bundle：插件位于外置 `plugins/modules/`，不得依赖项目内相对 `require`；内核 `kernel.cjs` 只含 cordis + kernel 服务（+ Node 内置模块），动态插件加载仍在 loader。
- 三份清单中 `modules.json` 退役；`plugins.json` / `front.json` 的字段语义（`enabled:false`、`kind:"component"`、`pages`、`config`、`label`、`group`）保持不变。
