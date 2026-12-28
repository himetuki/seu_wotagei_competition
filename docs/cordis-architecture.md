# Cordis 服务化与解耦架构

> 《Y.StageX 手册》章节 · 面向开发者与维护者。
> 本文说明 `refactor/cordis-decouple` 之后当前实现的架构：Cordis `Service` 化内核、装配/卸载时序、路由 scope 与 tail 层、清单与元数据单一来源、插件自包含边界、前端生命周期与验证关口。
> 开发者权威契约仍以仓库根目录 [`AGENTS.md`](../AGENTS.md) 为准；历史设计决定见 [`cordis-decouple-plan.md`](./cordis-decouple-plan.md)（**已实施（历史设计记录）**）。

## 0. 一句话与改造边界

后端与前端的内核能力全部收敛为 Cordis `Service`（`server/cordis/services/`、`web/{ui,api,state}.mjs`），装配器只做「读清单 → 挂插件 → 统一初始化数据库 → 收尾」；插件之间、插件与内核之间的依赖全部走 Cordis 原生 `inject` / `ctx.provide` / `Service`，不再有手写静态白名单、模块级运行时单例或 `modules.json` 双源。

| 维度 | 当前实现（以此为准） |
|------|----------------------|
| 后端内核服务 | `ctx.server`、`ctx.db`、`ctx.modules`、`ctx.paths`、`ctx.manifest`（内核 Service）+ `ctx.assembly`（装配器安装的 Service） |
| 前端内核服务 | `ctx.ui`、`ctx.api`、`ctx.state`（均为 Cordis `Service` 类） |
| 插件依赖 | Cordis 原生 `inject` 等待：未提供的服务让 fiber 停在 `PENDING`，后挂 provider 用 `ctx.provide` / `Service` 提供后自动唤醒；无 `KNOWN_SERVICES` / `unknownInjects` 静态白名单 |
| 装配清单 | 仅 `server/plugins.json`（后端）与 `web/front.json`（前端）两份 |
| 页面元数据 | 单一来源 = 插件 `apply` 内 `ctx.modules.registerPage(...)`；`modules/modules.json` 已删除 |
| 共享路由 | 全部迁为纯后端功能插件：`modules/core-data-api`、`core-test-api`、`core-module-gateway`、`core-static-routes`；`server/routes/` 只剩 `index.js` 注册 404/错误 tail 层 |
| 数据库定义 | 定义注册表归 `ctx.db` 服务实例持有；`define()` 归属调用方 fiber，卸载时注销定义但保留 SQLite 数据；装配器挂载完插件后统一 `ctx.db.initialize()` |
| 插件自包含 | `modules/<id>/` 后端代码只能 `require` Node 内置模块、同目录相对模块、使用 `ctx` 注入服务；禁止 `require` 项目内 `server/` 文件、跨目录相对路径与 npm 包（`plugin-isolation.test.js` 扫描守门） |
| 路由卸载 | `ctx.server.route()` 的 scope 由调用方 fiber 决定；fiber 卸载自动物理移除该 scope/该 owner 的层；404/错误兜底走 `router.tailLayers`，永远排在主层（含热重挂层）之后 |

## 1. 后端服务清单与依赖

所有服务都以 Cordis `Service` 子类实现，构造时自动 `provide` 服务名；方法内的 `this.ctx` 经 Cordis traceable 代理指向**调用方 ctx**，所以注册类 API（`route` / `define` / `registerPage` / `onReady`）能自动绑定调用方 fiber 并在卸载时回收。

| 服务 | 实现位置 | 提供方 | 关键 API | 归属/回收 |
|------|----------|--------|----------|-----------|
| `ctx.server` | `server/cordis/services/server.js` | `createBackendRoot(deps)` | `app`、`route(cb)`、`log(...args)`、`sendFile(req,res,filePath)`、`multer`、`multerVersion`、`drainScope(name,opts)`、`resumeScope(name)`、`removeScope(name)`、`__bindScope(name)`（装配器内部用） | 路由层归属调用方 fiber；卸载时 `removeScope` / `removeOwnerLayers` 物理移除 |
| `ctx.db` | `server/cordis/services/db.js` | `createBackendRoot(deps)` | `get`、`init`、`exists`、`sql(q,p)`、`define(defs)`、`definitions()`、`initialize()`、`ready`、`onReady(fn)`、`manager` | 定义与 `onReady` 回调归属调用方 fiber；卸载时注销该 fiber 登记的定义/待触发回调，SQLite 数据保留 |
| `ctx.modules` | `server/cordis/services/modules.js` | `createBackendRoot(deps)` | `registerPage(meta)`、`unregister(id)`、`get(id)`、`list()` | 页面登记归属调用方 fiber；卸载自动注销（仅当 owner 匹配）；首见顺序墓碑保留 |
| `ctx.paths` | `server/cordis/services/paths.js` | `createBackendRoot(deps)` | `resolve()`、`appRoot()`、`pluginsDir()`、`resourceDir()`、`jsonDir()`、`sqliteDir()`、`sqliteFile()`、`musicsDir()`、`modulesDir()`、`backendManifestPath()`、`frontManifestPath()`、`isPortable()`、`portable()`、`joinPath`、`safeJoin`、`safeBasename`、`assertSafeId` | 纯只读封装；底层规则仍来自 `server/paths.cjs` 与 `server/utils.js`（打包进 kernel 的依赖参数） |
| `ctx.manifest` | `server/cordis/services/manifest.js` | `createBackendRoot(deps)` | `backendPath`、`frontPath`、`readBackend`、`readFront`、`entriesOf`、`entryIdOf`、`metaByTarget`、`mutateBackend`、`mutateFront`、`persistFront` | 无 fiber 所有权（清单是全进程共享文件）；写入为原子写（临时文件 + rename）；有独立单测 `server/cordis/services/manifest.test.js` |
| `ctx.assembly` | `server/cordis/loader.js` 的 `AssemblyService` | 装配器在挂载业务插件**之前**安装 | `status`、`toggle`、`reload`、`setConfig`、`toggleFront`、`mountPlugin`、`unmountPlugin` | 状态归 `BackendSupervisor` 实例（无模块级单例）；暴露给管理面插件（`plugin-manager` inject `assembly`） |

服务依赖关系与约束：

- 六个后端服务都挂在根 ctx 上。`ctx.server` / `ctx.db` 的底层依赖（`app`、`dbManager`、`paths.cjs`、`utils.safe*`、`multer` 等）经 `createBackendRoot(deps)` 参数注入——`create-root.cjs` 只允许 `require("cordis")` 与 Node 内置模块，打包产物 `server/cordis/kernel.cjs` 不内联任何项目 `server/` 文件。
- 插件间依赖：一方在 `apply` 内 `ctx.provide(name, value)`（或以 `Service` 子类注册），另一方在 `inject` 中声明该服务名即可；插件 `inject` 只能是**数组或对象**（cordis@4.0.0-rc.9 不支持字符串形式）。
- 启动期找不到提供者的 `inject`：fiber 停在 `PENDING` 不阻塞后续装配（支持清单后方的 provider 唤醒前方依赖方）；全部挂载完成后仍 `PENDING` 的 fiber 由装配器记 error、从已挂集合移除并 `dispose()`。管理面热挂不允许 `PENDING`（见 §2.4）。
- `server/plugins.json` 条目的 `provides` 字段可以保留但**不再参与校验或白名单**；服务可见性只由 Cordis 的 `provide/inject` 决定。

## 2. 装配与卸载时序

### 2.1 启动装配 `assembleBackend(deps)`

`server/cordis/loader.js` 暴露 `assembleBackend(deps)`，返回 `{ ctx, supervisor, migrated, legacy: [], disabled, errors }`（`legacy` 恒为空数组，保留只为兼容调用方读取）。步骤：

1. **读后端清单**：经 `ctx.manifest.readBackend()` 读 `server/plugins.json`（或便携目录/`deps.pluginsPath` 改道）。缺 `plugins` 数组/损坏 → 记 error 并跳过全部插件（服务器仍可启动，但无业务插件）。重复 id 静默跳过；非法 id（非 `^[a-z0-9][a-z0-9-]*$`）记 error 跳过；`enabled:false` 收进 `disabled`；无 `plugin.js` 的条目记 error 跳过（不再有 legacy 全投影回退）。
2. **创建根 Context 与内核服务**：`createBackendRoot(deps)` 创建 `Context`，安装 `paths` / `manifest` / `modules` / `db` / `server` 五个 Service（不预投影任何页面元数据）。
3. **安装装配控制服务**：`new BackendSupervisor({ ctx, serverLog })` + `new AssemblyService(ctx, supervisor)`——必须在业务插件之前，因为 `plugin-manager` 等插件 `inject: ["assembly"]`。
4. **顺序挂载插件**：按清单顺序 `await supervisor.mountPlugin(id, config, { allowPending: true })`。挂载前校验/包装导出（`wrapPlugin`：要求 `apply` 函数；`apply` 开头调用 `ctx.server.__bindScope("plugin:<id>")` 绑定稳定 scope 名；兼容对象插件与函数插件）；`await ctx.plugin(wrapped, config)`。boot 阶段允许 `PENDING`，等清单后方 provider 在后续挂载中提供对应服务时由 Cordis 自动唤醒；单个插件挂载抛错记入 `errors` 与 `supervisor.errors` 并继续后续插件。
5. **唤醒扫尾**：等待所有已挂 fiber `fiber.await()` 暴露异步/唤醒后的错误；随后扫描仍处于 `PENDING` 的 fiber——记录「inject 引用未提供的服务」error、从 supervisor 移除并 `dispose()`。
6. **数据库初始化**：`await ctx.db.initialize()`——创建 SQLite 引擎、物化内置库与全部已登记定义、执行一次性 JSON→SQLite 迁移；随后触发 `ctx.db.onReady` 回调（如 `music-library` 的启动扫描）。
7. 返回装配结果。`server.js` 之后调用 `setupRoutes(app)` 只登记 tail 层（404 / 错误兜底），再 listen。

### 2.2 数据与页面元数据时序

- `ctx.db.define(defs)` 在装配期**只登记**（归属调用方 fiber）；`initialize()` 统一遍历 `definitions()`（内置 + 模块登记）物化。若 `define()` 发生在 `ctx.db.ready === true` 之后（热挂插件），立即 `materializeDefinition` 物化该定义。卸载插件 = 注销该 fiber 登记的定义（同名新 owner 不被误删），SQLite 数据行保留。
- 需要启动期数据库操作的插件用 `ctx.db.onReady(fn)` 表达依赖：未就绪则入队，`initialize()` 完成后执行，返回的 cleanup 随调用方 fiber 回收；已就绪则立即执行。典型用法：`music-library` 在 `onReady` 里执行 `scanner.initializeMusicScanner()`。
- `ctx.modules.registerPage(meta)` 在插件 `apply` 内调用；`ctx.modules.list()` 按**首见 id 顺序**输出，与 `server/plugins.json` 顺序一致（也即历史 `/api/modules` 顺序）。禁用到重新启用（注销 → 重注册）仍回到原位置（首见序墓碑）；插件卸载自动注销本 fiber 注册的页面（仅当当前登记 owner 仍为该 fiber）。

### 2.3 路由 scope、tail 层与排空

- **scope 归属由调用方 fiber 推导**（`resolveScope`）：`ctx.server.route(cb)` 不再依赖 `__enterScope/__exitScope` 单变量。loader 包装路径使用稳定名 `plugin:<id>`；未经包装直接 `ctx.plugin` 的插件使用 `plugin:auto:<fiber.uid>`；子插件沿父 fiber 继承最近绑定，卸载时只移除自己登记的层（`removeOwnerLayers`），父 scope 不受影响。
- `route(cb)` 回调签名 `cb(scope, { db, serverLog, dataDir })`：`scope` 与 Express app 同面（`get` / `post` / `put` / `delete` / `all` / `use`）；`db` 即 `ctx.db` 服务；支持在 `apply` 内同步注册，也支持异步/回调中稍后注册（仍归属发起调用的插件 fiber）。
- fiber 卸载 → 该 scope 全部 layer 从 `router.layers` **物理移除**，后续请求立即 404（disable 语义）或由重挂后的新层接管。
- **tail 层**：`YRouter` 新增 `tailLayers` 与 `useTail(...)`；`server/routes/index.js` 的 `setupRoutes(app)` 只把 `handle404` / `handleErrors` 注册到 tail。分发顺序恒为「主层（含全部插件层与热重挂的新层）→ tail 层」，404/错误兜底不再因插件注册/重挂顺序抢先应答。
- **排空语义（P6a）保持**：管理操作卸载/重挂前调用 `drainScope(name)`——标记 draining，命中该 scope 路由的新请求立即 `503 {"error":"plugin <id> is reloading"}` + `Retry-After: 1`（HEAD 无响应体），等在飞请求归零后返回；超时默认 15s（`Y_STAGE_DRAIN_TIMEOUT_MS` 可覆盖），超时告警并强制继续。
- **微窗口拦截（P6b）**：`drainScope` 记录该 scope 的路由模式快照；当层已被移除而重挂尚未完成（dispose → 重挂间隙）且尚未 `resumeScope` 时，命中原模式的请求同样得到 503，不会落到 404 兜底。`resumeScope` 清除 draining 与模式快照。无路径中间件（`scope.use(fn)`，pattern 为 null）不参与模式快照，且按约定仍应避免使用。
- 排空、卸载、重挂期间**按插件 id 串行**（`BackendSupervisor.serialized(id, ...)` 的 Promise 链），避免并发 toggle/reload/config 交错。

### 2.4 管理面操作（`ctx.assembly`）

| 操作 | 行为 |
|------|------|
| `toggle(id, enabled)` | 先经 `ctx.manifest.mutateBackend` 写回条目 `enabled`（原子写）；启用 = `mountPlugin(id, config, { evict: true })`（排空保标记 → dispose 旧 fiber → 逐出缓存 → 重挂 → `resumeScope`）；停用 = `unmountPlugin(id, { drain: "clear" })`（排空 → dispose → `resumeScope`，后续 404）。失败记入 `errors` 并返回 `{ ok:false, error }`。 |
| `reload(id)` | 要求条目存在且未禁用；`mountPlugin(id, config, { evict: true })`：排空 → dispose → 逐出**整个插件目录**的 `require.cache`（含 `./scanner`、`./routes` 等兄弟模块）→ 重新 `require` 并 `ctx.plugin`。改盘即生效。 |
| `setConfig(id, config)` | 写回/删除清单条目 `config`；插件已启用且已挂载时先 `drainScope`，再 `fiber.update(config)`（Cordis 原生配置更新：声明了 `Config` 时校验/归一化 + 同一 fiber 重启 re-apply，与初次 `ctx.plugin(exported, config)` 走同一条路径；未声明时原样透传），`await fiber.await()`，最后 `resumeScope`。不再「卸载 → 逐出缓存 → 重挂」；未挂载（如先前挂载失败）则走一次真实挂载。当前内置后端插件均未声明 `Config` 或读取第二参、后端清单也无 `config` 项，因此该入口当前只写盘并重放 `apply`，不保证业务效果；实际静态配置在 `web/front.json` 的页面条目中。 |
| `toggleFront(id, enabled)` | 写回 `web/front.json` 的 `enabled`（专用串行键 `"__front__"` 防并发写坏）；前端插件生命周期 = 页面生命周期，刷新页面后生效。 |
| `mountPlugin` / `unmountPlugin` | 供装配器与 `toggle`/`reload` 复用；管理面热挂默认 `allowPending: false`——若 `inject` 的服务未提供导致 fiber `PENDING`，立即 `dispose` 并抛出「inject 的服务未提供」错误。boot 路径才传 `allowPending: true`。 |

自保护与管理面错误语义：

- `plugin-manager` 插件自身承载请求所在 scope：对自己的 `toggle`（启用/禁用两方向）、`reload`、`setConfig` 一律 400 拒绝（`plugin-manager/plugin.js` 内实现，不是内核特权）。
- 每次操作后 `ctx.emit("plugins.updated", status())` 广播快照（预留事件）；HTTP 层把异步结果 `.then(r => res.json(r))`、异常兜底 500 JSON。
- `status()` 直接输出 `{ backend, front }`：后端条目 `{ id, name, icon, kind:"plugin", enabled, mounted, error, config, label? }`，前端条目 `{ id, name, icon, enabled, kind, label?, group? }`。`label` / `group` 由 `ctx.manifest.metaByTarget()` 从清单条目直接补入，**不再由 plugin-manager 读盘**。

### 2.5 配置文件容错

- 后端清单读取失败/无 `plugins` 数组 → 不挂载任何插件，记录 error，服务器仍可启动；`ctx.manifest.mutateBackend` 磁盘读失败时退回最近一次成功快照整包写并打印警告。
- 前端清单获取失败/解析失败 → `parseManifest` 返回 null，前端按空清单装配，页面渲染占位，不白屏。
- 清单写入原子化：写 `<file>.tmp` 后 rename；rename 失败退回直接写并清理临时文件。只读目录写盘失败返回 `persisted:false`；不要假定内存态一定已更新（`toggleFront` 需刷新后才生效，`setConfig` 可能重新从磁盘读到旧配置，以状态查询/实际结果为准）。

## 3. 清单与元数据单一来源

### 3.1 两份装配清单

| 清单 | 作用 | 条目格式 |
|------|------|----------|
| `server/plugins.json` | 后端装配（顶层 `{ plugins: [...] }`，未知顶层字段透明） | `{ target: "modules/<id>", enabled, config?, label? }`；`provides` 可保留但无校验作用 |
| `web/front.json` | 前端装配（顶层 `{ plugins: [...] }`，未知顶层字段透明） | 页面条目 `{ target: "modules/<id>", enabled, config? }`；组件类插件追加 `kind:"component"` + `pages:[…]`；可带 `label?`、`group?` |

- `enabled:false` = 不挂载（后端路由/页面 404、前端代码不 import/不下载），SQLite 数据保留；未列出 = 不挂载。
- `config` 作为 `apply(ctx, config)` 第二参（后端；插件声明 `Config` schema 时由 Cordis 在初次挂载与 `fiber.update` 时统一校验/归一化，未声明时原样透传）；前端页面条目 `config` 作为 component 的 `meta` 传入（组件装配键 `compose` / `slots` / `components`）。
- 纯后端功能插件（`music-library`、`core-data-api`、`core-test-api`、`core-module-gateway`、`core-static-routes`）只进 `server/plugins.json`；组件类插件只进 `web/front.json`（`kind:"component"` 且 `enabled !== false` 是 `core-module-gateway` 插件 `resolveComponentDir` 放行 `/m/component-*/**` 静态资源的依据，fail closed）。
- 页面元数据**不再**来自任何独立清单（`modules/modules.json` 已删除）：唯一来源是后端插件 `apply` 内 `ctx.modules.registerPage({ id, name, description, icon, nav, order })`。`list()` 投影固定 7 字段并自动补 `route: "/m/<id>/"`。
- 顺序：`ctx.modules.list()` 输出顺序 = 插件挂载顺序 = `server/plugins.json` 顺序（历史上与旧 `modules.json` 顺序一致）；首见序墓碑保证禁用→启用后位置不变。
- `label` / `group`：清单条目的可选显示元数据，由 `ctx.manifest.metaByTarget()` 汇总、`ctx.assembly.status()` 直接输出给管理页；`group` 仅主题组核心条目声明（`{ name, members? }`）。

### 3.2 共享路由插件化

| 插件 | 原实现 | 当前端点/职责 |
|------|--------|---------------|
| `modules/core-data-api` | `server/routes/api-routes.js` | `POST /api/winners`、`POST /api/winner`、`GET /resource/json/winner.json`、`POST/GET /api/data/:collection`、`GET /api/data/:collection/:id`、`POST /api/reset-winners`（含原型污染键拒绝） |
| `modules/core-test-api` | `server/routes/test-routes.js` | `/api/test/read`、`/api/test/write`、`/api/test/delete/:id`、`/api/test/reset`、`/api/test/status` |
| `modules/core-module-gateway` | `server/routes/module-routes.js` | `GET /api/modules`、`GET /m/:id`（尾斜杠 302 / 服务 `index.html`）、`GET /m/:id/*`（模块资源 + 组件资源白名单放行、路径穿越两道防护） |
| `modules/core-static-routes` | `server/routes/static-routes.js` | `GET /resource/json/:jsonfile`（真实文件优先，回退同名 SQLite 文档）、`GET /`、`GET /index` |
| `server/routes/index.js` | 原共享路由分层 | 仅 `setupRoutes(app)`：`app.useTail(handle404)`、`app.useTail(handleErrors)` |

这些插件与页面插件使用同一套契约（Cordis 插件 + `apply` + `ctx.server.route`），可被管理页启停/热重载；被停用时对应端点在物理上消失（404）。

## 4. 插件自包含边界（硬约束）

`modules/<id>/` 下的**后端 JS**（`plugin.js` 及同目录兄弟模块，例如 `music-library/{plugin,scanner,routes}.js`）只能：

1. `require` **Node 内置模块**（`fs`、`path`、`crypto` 等，含 `node:` 前缀）；
2. `require` **同目录相对模块**（`./scanner`、`./routes`）；
3. 使用 `ctx` 注入服务：`ctx.server`（含 `multer` / `multerVersion` / `sendFile` / `log` / `route`）、`ctx.db`、`ctx.modules`、`ctx.paths`、`ctx.manifest`、`ctx.assembly`。

禁止：

- `require` 项目内 `server/` 文件（如 `../../server/...`、`../utils`、`../database`）；
- 跨目录 `require`（`../`、绝对路径）；
- `require` 第三方 npm 包（便携 bundle 的 `app/` 没有 `node_modules`，外部插件不在 bundle 模块图内，例如 `multer` 必须用 `ctx.server.multer`）。

守门测试：`server/cordis/plugin-isolation.test.js` 静态扫描 `modules/**`（排除 `front/`、`_template/`、`node_modules/`）的全部 `.js/.cjs/.mjs`，断言零违规、且无任何文件 require 已退役的 `module-loader` / `module-registry` / `modules.json`。

范式示例 `modules/music-library/plugin.js`：

```js
const { createMusicScanner } = require("./scanner");
const { registerMusicRoutes } = require("./routes");

module.exports = {
  name: "music-library",
  inject: ["server", "db", "paths"],
  apply(ctx) {
    const log = (msg, type) => ctx.server.log(msg, type);
    const scanner = createMusicScanner({ paths: ctx.paths, db: ctx.db, log });

    ctx.server.route((app) => {
      registerMusicRoutes(app, {
        scanner, log,
        paths: ctx.paths,
        multer: ctx.server.multer,
        multerVersion: ctx.server.multerVersion,
      });
    });

    ctx.db.onReady(() => scanner.initializeMusicScanner());
  },
};
```

`server/cordis/loader.js` 保持动态 `require` 外置插件路径（真实磁盘文件，参与真实 `require.cache`），而 `create-root.cjs` 与 `services/` 不 `require` 任何项目模块——两者共同保证 dev 与便携 bundle 形态语义一致。

## 5. 前端生命周期（Cordis Service 化）

| 服务 | 实现 | API 要点 |
|------|------|----------|
| `ctx.ui` | `web/ui.mjs` `UiService` | 页面表：`register({ key, component })`、`unregister(key)`、`render(key, meta, container)`；组件表：`registerComponent(name, factory)`、`unregisterComponent(name)`、`component(name)`、`listComponents()`；生命周期：`dispose()` |
| `ctx.api` | `web/api.mjs` `ApiService` | `get(path)`、`post(path, body)`、`del(path)`；origin 相对路径；非 2xx 抛 `Error` 带 `status`；JSON 解析失败回退文本 |
| `ctx.state` | `web/state.mjs` `StateService` | `get(key)`、`set(key, val)`；`set` 经安装期 root ctx 广播 `state:changed { key, val }` |

`ctx.ui` 所有权与回收：

- `register` / `registerComponent` 记录调用方 fiber 为 owner，并登记 `ctx.effect`；fiber 卸载时自动注销，且**仅当当前登记仍属于该 owner** 才移除（后注册覆盖先注册时，先插件卸载不会误删后插件登记）。
- `register` 的 page 被自动注销且该 key 正是当前渲染时：先调用其 cleanup，再清空容器（避免残留失效 DOM）。
- `unregister(key)` 显式注销页面；`unregisterComponent(name)` 显式注销组件；`render` 重复渲染同一容器前先调用旧 cleanup；未注册页面渲染占位提示 `<div class="plugin-placeholder">…</div>`。
- `dispose()` 只卸载当前渲染（cleanup + `current=null`），不清空注册表（注册随各自 fiber 卸载回收）。
- 页面表（key = 模块 id，kernel 按 URL 自动 render）与组件表（name 自由，kernel 永不自动渲染，只由页面显式 `ctx.ui.component(name)` 取用）互不覆盖。

`web/loader.mjs`：`parseManifest`、`targetId`、`matchPage`、`pluginsForPage`、`primaryEntry`、`moduleIdFromPath`、`pluginUrl`——已删除 `KNOWN_SERVICES` / `unknownInjects` 预校验，未知/未提供的 `inject` 交由 Cordis 原生等待并在装配后检测。

`web/kernel.mjs`：

- `createFrontendRoot()`：新建 `Context` 并安装 `ui` / `api` / `state` 三个 Service。
- `assemblePage({ moduleId, manifest, container, loadPlugin?, createRoot?, log? })`：按 `front.json` 过滤当前页条目 → 逐个 `await import(/m/<id>/front/plugin.js)` → `await ctx.plugin(exported, entry.config)`；若 fiber 停在 `PENDING`，解析未满足的 inject、`await fiber.dispose()` 并记入 errors；全部完成后 `ctx.emit("kernel:ready", { moduleId })`，按主条目 `config` 调 `ctx.ui.render(...)`；返回 `{ ctx, errors, dispose }`。`dispose()` 幂等：先 `ctx.ui.dispose()`，再逆序 `await fiber.dispose()`。
- 浏览器入口 `start()`：从 `location.pathname` 解析模块 id，取 `/web/front.json`，调用 `assemblePage`。

## 6. 数据库模块

`server/database.js` 导出：

- `dbManager`：进程内默认管理器（由 `server.js` 注入 `ctx.db`，`--test` 复用）；
- `databases`：10 个内置库定义（`winners`、`settings`、`statistics`、`player1`、`player2`、`tricks`、`tricks_for_group2`、`musics_list`、`musics_list_ex`、`award`）；
- `createDbManager()`、`materializeDefinition(manager, def)`、`openDatabase(manager, defs)`。

不再导出 `registerModuleDatabases` / `getAllDatabaseDefs` / `initializeAllDatabases`，也没有全局 `moduleDatabases` 数组；模块自定义定义全部经 `ctx.db.define` 登记进 `DbService`。

`openDatabase(manager, defs)` 由 `ctx.db.initialize()` 调用：创建 SQLite 引擎（`resource/sqlite/y-stage.sqlite`）→ 逐个 `materializeDefinition`（`INSERT OR IGNORE` docs 行 + 建立 lowdb 兼容对象）→ 首次迁移（`__meta__.dataSource !== "v2"` 时把 `resource/json/<name>.json` 导入 SQLite 并删除文件，随后写 `dataSource=v2`）。内置 + 模块定义基线共 25 个库（selfcheck A2 校验）。

## 7. 验证与测试关口

| 命令 | 覆盖 |
|------|------|
| `node server/run-unit-tests.js` | **24 个** `*.test.js`（server 13 + web 11），逐文件子进程隔离，任一失败退出码 1 |
| `node server.js --test-cordis` | 装配自检 v2：A1 装配零错误；A2/A2b 数据库定义基线 25 个 + 引擎已初始化；A3 `ctx.modules.list()` 单一来源投影与顺序；A4 探针插件（route/define/registerPage/effect 回收 + 数据保留）；A5.1–A5.4 Cordis 原生 inject 等待、provider 唤醒、管理面 PENDING 拒绝且无残留；A6.1–A6.8 管理链路（快照/group 基本检查、toggle、reload 可用性、fiber.update config、自保护）；A6.9.1–A6.9.8 排空端到端（含 HEAD 无体、其他 scope 不受影响、重挂后新 handler、toggle off 404；**微窗口拦截由 `server/http/router.test.js` 单测覆盖**）；`--empty` 覆盖空清单分支 |
| `node server.js --test` | 数据库操作回归 6 项，测完自动退出 |
| `node scripts/endpoint-diff.js --compare` | 35/35 端到端 HTTP 行为基线逐字节对比；**不重录**（`endpoint-baseline.json` 不重录直绿） |
| `npm run build` | `vendor:petite-vue` → `build:kernel` → `build:web` → `build:server` |
| `node scripts/make-portable.js [--zip]` | 便携打包（bundle 形态，默认）；产出 `YStageX-Portable/`，可对便携目录做启动/热重载/插件自包含冒烟 |

24 个单测文件明细：

- server 侧 13：`server/paths.test.js`、`server/utils.test.js`、`server/http/{index,router,shim,static}.test.js`、`server/cordis/services/{modules,server,db,manifest}.test.js`（其中 `manifest.test.js` 覆盖 `ctx.manifest` 读写 / 原子写 / 损坏兜底 / 清单改道）、`server/cordis/plugin-isolation.test.js`（插件自包含边界）、`server/database.test.js`（`openDatabase` 的引擎/物化/一次性 JSON→SQLite 迁移与 `materializeDefinition`）、`server/core-plugins.test.js`（`core-data-api` 的 winners/winner/data/reset + 原型污染键 400；`core-static-routes` 的 JSON 穿越 400 / 真实 JSON 200）。
- web 侧 11：`web/loader.test.js`、`web/icons.test.js`、`web/ui.test.js`、`web/kernel-lifecycle.test.js`、`web/lib/{random,persist,undo,reactive,timers,body-class}.test.js`、`web/components/compose.test.js`。

**浏览器全功能回归（2026-12-22）**：对全部 22 个页面与核心流程（设置 CRUD/TXT 导入、音乐上传/回收、主题切换、插件启停/热重载/config/主题组、抽签→播放→退出→选胜者→推进、搬化棒/体态传技计时与记录、可视化编排预览/保存/连线/组合舞台、导航与 404/API 兜底）完成完整 Chromium 回归；期间定位并修复 `battle-group1` / `battle-group1-2` 退出比赛模式后立即点选胜者时 `innerText` 因布局时序返回空串导致误报「选手名称无效」/空胜者的缺陷（读取改用 `textContent`，见 `docs/plugin-development.md` §3.6「DOM 文本读取纪律」与 `AGENTS.md` §6.3）。响应式页面（petite-vue）依赖 DOM Comment 节点插入、音频流程依赖 HTMLAudio 解码；简化/自定义无头内核缺失这些能力时会误报，须在完整 Chromium/Chrome 中复验。

## 8. 迁移注意与已退役机制

已删除/不再有效（源码或文档中如仍出现，仅应作为历史说明）：

- `modules/modules.json`、`server/module-loader.js`、`server/module-registry.cjs`（页面元数据双源与投影器）；
- `server/routes/{api-routes,test-routes,module-routes,static-routes}.js`（迁为 `core-*` 插件）；
- `server/music-scanner.js` 与 `server/routes/music-routes.js`（迁入 `modules/music-library/`）；
- `KNOWN_SERVICES` / `unknownInjects` / `providedByEntries` 静态白名单，清单 `provides` 的 inject 白名单作用；
- loader 的 `preserveProjectionOrder` / `relocateScopeLayers` / `baseLayerCount` 补丁，以及 `__enterScope/__exitScope` 全局当前 scope；
- loader 模块级 `runtime` 单例（状态归 `BackendSupervisor` 实例）；
- `database.js` 的 `registerModuleDatabases` / `getAllDatabaseDefs` / `initializeAllDatabases` 与全局 `moduleDatabases`；
- 旧路由环境 `{ dbManager, serverLog, dataDir }`（现为 `{ db, serverLog, dataDir }`，`db` = `ctx.db` 服务）；
- 「路由必须在 apply 同步窗口内注册」的硬约束（仍推荐在 `apply` 内注册，但路由 scope 已绑定调用方 fiber，支持异步注册）；
- 插件注册后的手写 `ctx.effect(() => () => ctx.modules.unregister(id))` / 组件 `ctx.effect` 清理（`registerPage` / `define` / `onReady` / `register` / `registerComponent` 均自动绑定调用方 fiber 回收；自定义清理仍可用 `ctx.effect`）；
- 「config 更新 = 卸载 → 逐出缓存 → 重挂」的旧路径（现走 Cordis `fiber.update(config)`，与初次挂载共用 Config 校验/归一化路径，不逐出缓存；`reload` 与重新启用 `toggle` 才会逐出缓存重挂）。

保持不变（兼容性承诺）：

- 35 条 HTTP 行为基线逐字节一致（`scripts/endpoint-baseline.json` 不重录）；
- SQLite 文档名、默认值与 `resource/json` 一次性迁移语义不变；
- 安全防护不变：路径穿越两道防护、原型污染键拒绝、原子写、清单/插件 id 校验、静态组件白名单 fail-closed、SQLite 损坏隔离、管理面自保护；
- `server/plugins.json` / `web/front.json` 字段语义不变（`enabled:false`、`kind:"component"`、`pages`、`config`、`label`、`group`）；
- 便携 bundle 形态不变：`plugins/` 与 `resource/` 外置可写，`app/` 无 `node_modules`。
