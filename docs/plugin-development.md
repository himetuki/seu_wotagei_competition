# 插件开发技术参考（Plugin Development Reference）

> 本文是 **Y.StageX** 插件开发的**完整技术参考**（对应 v6.4.1）：API 签名、参数、数据结构、生命周期与错误语义。
> 入门教程见 [`docs/tutorial.md`](./tutorial.md)；架构总览见 `AGENTS.md` 与 [`cordis-architecture.md`](./cordis-architecture.md)。
> 所有签名均与当前实现核对过；cordis 内核的实测 API 结论（K1-K20）收录在 `server/cordis/selfcheck.cjs` 头注释。

---

## 目录

1. [插件形态总览](#1-插件形态总览)
2. [后端插件 API](#2-后端插件-api)
3. [前端插件 API](#3-前端插件-api)
4. [结构参考](#4-结构参考)
5. [错误语义与边界](#5-错误语义与边界)
6. [工具链与验证](#6-工具链与验证)

---

## 1. 插件形态总览

> **执行约定（面向实现任务的 Agent）**：如无特别说明，功能改动只发生在任务指定的 `modules/<id>/` 目录与必要的装配清单条目中；不要修改内核、共享设施或其他模块。既有受控例外：缺图标时可按 §3.7 向 `web/icons.mjs` 追加；L1 共享资产仅允许维护性改动，须同步同名测试并复跑单测与 HTTP 基线。默认交付形态：页面模块（后端 `plugin.js` + 前端 `front/plugin.js` + 静态骨架/样式 + 两份清单条目）；仅被多页复用的有生命周期 UI 才做组件类插件（仅 `web/front.json`）；无页面的后端能力做纯后端插件（仅 `server/plugins.json`）；换肤能力按 §1.5 主题组交付。未明确的清单字段默认值见 §4.1（如 `enabled` 默认启用、`pages` 缺省仅匹配自身 target、`nav`/`order` 等省略时按实现既有默认投影）；不要新增与需求无关的模块、接口或依赖。

### 1.1 目录结构（页面模块）

```
modules/<模块id>/
├── plugin.js            # 后端插件（CommonJS，必须）
├── index.html           # 页面（必须）：静态骨架 + #plugin-root + 内核标签
├── style.css            # 样式（可选，页面同目录相对引用）
└── front/
    ├── plugin.js        # 前端插件（原生 ESM，必须）
    └── view*.js         # 组件实现（可选拆分，同目录相对 import）
```

加载方式：

| 文件 | 加载者 | 方式 |
|------|--------|------|
| `plugin.js` | 服务端 cordis loader | `require(磁盘绝对路径)`（参与真实 `require.cache`，热重载可逐出整个插件目录） |
| `index.html` / `style.css` | `core-module-gateway` 插件的 `/m/:id/*` 路由 | HTTP |
| `front/plugin.js` 及其 import 图 | 浏览器内核 loader | `import("/m/<id>/front/plugin.js")` 动态导入（`enabled:false` 不下载） |

> 上表是**页面模块**的标准形态；组件类插件见 §1.4，主题插件见 §1.5。**纯后端功能插件**（无页面、无前端插件、不进导航）只有 `plugin.js` 及同目录兄弟模块，只进 `server/plugins.json`；既有实例：`modules/music-library/` 与 `modules/core-*`。

**后端自包含硬约束**：`modules/<id>/` 下后端代码（`plugin.js` 及同目录兄弟模块）只能 `require` Node 内置模块、同目录相对模块，或使用 `ctx` 注入服务；不得 `require` 项目内 `server/` 文件、跨目录相对模块或 npm 包（便携 bundle 的 `app/` 没有 `node_modules`）。由 `server/cordis/plugin-isolation.test.js` 静态扫描守门。

### 1.2 导出形状对照

| | 后端 `plugin.js` | 前端 `front/plugin.js` |
|---|---|---|
| 模块格式 | CommonJS（`module.exports =`） | 原生 ESM（`export default`） |
| 必填字段 | `apply(ctx)` | `apply(ctx)` + 注册的 `key` |
| 可选字段 | `name`、`inject`、`Config` | `name`、`inject` |
| `inject` | 数组或对象（cordis@4.0.0-rc.9 不支持字符串形式）；内建服务 `server` `db` `modules` `paths` `manifest` `assembly` + 其他插件 `ctx.provide` 的服务 | 数组或对象；内建服务 `ui` `api` `state` |
| 运行环境 | Node（服务进程内） | 浏览器（页面内） |
| 不可 import | 不得 `require` 项目内 `server/`、跨目录模块或 npm 包（只用 Node 内置 + 同目录相对 + `ctx` 服务） | 不得 import 内核文件或 Node 模块 |

> `provide` 不是 Cordis 插件导出字段（loader 虽透传，Cordis 不会消费它）；提供服务一律在 `apply` 内调用 `ctx.provide(name, value)`，或使用 Cordis `Service`。

### 1.3 装配流程（谁在什么时候调用你）

**后端**：进程内 `assembleBackend(deps)`：读 `server/plugins.json` → `createBackendRoot(deps)` 创建根 Context 并安装五个内核 Service（`paths` / `manifest` / `modules` / `db` / `server`）→ `new BackendSupervisor` + 安装 `assembly` 服务 → 按清单顺序 `await ctx.plugin(wrapped, config)`（`wrapPlugin` 在 `apply` 开头 `__bindScope("plugin:<id>")`；`inject` 未满足的 fiber 先停在 `PENDING`，由清单后方 provider `ctx.provide` / `Service` 自动唤醒；挂载收尾仍 `PENDING` 记 error 并 dispose）→ 全部插件挂载后 `await ctx.db.initialize()`（引擎创建 + 内置/已登记定义物化 + 一次性 JSON→SQLite 迁移 + 触发 `onReady` 回调）→ `server.js` 调 `setupRoutes(app)` 仅登记 404/错误 tail 层 → listen。

**前端**：页面加载 `/web/kernel.js` → 从 `location.pathname` 解析模块 id → `fetch("/web/front.json")` → 过滤 `enabled !== false` 且 target/pages 匹配的条目 → `createFrontendRoot()` 安装 `ui/api/state` 三个 Service → 逐个 `await import("/m/<id>/front/plugin.js")` + `await ctx.plugin(exported, entry.config)`（若 fiber 为 `PENDING`：解析未满足的 inject、`dispose` 并记入 errors，继续后续条目）→ 全部完成后 emit `kernel:ready` → 对当前模块 id 调 `ui.render`。`assemblePage` 返回 `{ ctx, errors, dispose }`。

### 1.4 组件类插件形态（L2，P11）

组件类插件是**纯前端资产**：没有 `index.html`、没有后端 `plugin.js`，也不进 `server/plugins.json`、不进导航；只在 `web/front.json` 有一条 `kind:"component"` 条目。

```
modules/component-<名>/
├── front/
│   ├── plugin.js     # 组件注册（原生 ESM）：ctx.ui.registerComponent("<名>", factory)，inject 仅需 ["ui"]
│   └── view.js       # 组件工厂：factory(hostEl, props, ctx) => cleanup|void
└── style.css         # 可选；组件不自带 <link>，需要时由页面按 /m/component-<名>/style.css 引入
```

| | 页面插件 | 组件类插件 |
|---|---|---|
| 注册 API | `ctx.ui.register({ key, component })` | `ctx.ui.registerComponent(name, factory)` |
| 注册表 | 页面表（key 必须 = 模块 id） | 组件表（name 自由命名，建议 kebab-case） |
| 自动渲染 | kernel 按 URL 自动 `render` | **永不自动渲染**，只在页面 component 显式 `ctx.ui.component(name)` 取用时实例化 |
| 清单条目 | `web/front.json` + `server/plugins.json` | **仅** `web/front.json`：`{ kind: "component", pages: [...] }` |
| 资源放行 | 由页面模块条目决定 | `kind:"component"` 且 `enabled !== false` 是 `/m/component-*/**` 可被静态服务的**白名单依据**（`modules/core-module-gateway/plugin.js` 的 `resolveComponentDir`，fail closed：禁用即不服务） |
| 生命周期 | `register` 绑定调用方 fiber，卸载自动注销 | `registerComponent` 绑定调用方 fiber，卸载自动注销（仅当当前登记 owner 仍为该 fiber） |

跨页命中：`pages` 决定被哪些页面加载（`web/loader.mjs` 的 `matchPage`，缺省 = 只匹配 target 自身 id）；`enabled:false` 不 import、前端代码不下载。

### 1.5 主题插件形态（`component-theme-<主题id>`，主题插件组核心）

主题是 L2 组件类插件的特化形态。**目录契约**：`modules/component-theme-<主题id>/`（主题 id = 小写字母开头的 kebab-case，≤40 字符，与 `PUT /api/theme/active` 的校验同口径），仅 `front/{plugin,view}.js`（+ `theme.css` 等静态资产），无 `index.html`、无后端插件。

`web/front.json` 条目（`pages` 必须列出主题要生效的全部页面 id）：

```json
{ "target": "modules/component-theme-neon", "enabled": true, "kind": "component",
  "label": "霓虹主题核心",
  "group": { "name": "霓虹主题", "members": ["component-neon-penlights"] },
  "pages": ["home", "select", "..."] }
```

`apply` 内的职责（参考 `modules/component-theme-neon/front/plugin.js`）：

1. `ctx.ui.registerComponent("theme:<id>", factory)`——factory 渲染主题管理页的主题预览卡（`props.active` = 是否当前主题）；theme-manager 按 `"theme:"` 前缀枚举组件表自动发现，无需登记进任何页面
2. 资产注入无条件执行：挂自己的 `<link>` 样式与氛围层 DOM，样式规则全部挂在 `<html>` 主题类（如 `theme-neon`）之下——未激活零视觉残留
3. **自带激活逻辑**：`localStorage["ystage:theme"]` 同步初判（避免首屏闪默认主题）+ `GET /api/theme/active` 异步对账（系统级首选；接口 404/异常 → 静默保持本地）
4. 比赛演出守卫：`body.battle-mode` 下主题氛围全部退场只留背景图；`prefers-reduced-motion` 全量降级

纪律：主题之间互不 import（组件纪律第 7 条）；禁用主题插件 = 主题从主题页消失、页面回落默认皮肤。组内**组件成员** = 目录 `modules/component-<组id>-<名>/` 的普通组件插件（如 `component-neon-penlights` 荧光棒人浪），按命名约定自动归组；约定覆盖不到的成员可在核心条目 `group.members` 显式列出 id（清单中不存在的 id 跳过）。

---

## 2. 后端插件 API

### 2.1 导出契约

```js
module.exports = {
  name: "my-feature",              // string，可省略（loader 以清单 target 的 id 兜底）
  inject: ["db", "server", "modules"], // 只能是数组或对象；cordis rc.9 不支持字符串形式，可省略
  // Config: <StandardSchemaV1>,   // 可选：声明后清单 config 由 Cordis 校验/归一化
  apply(ctx, config) { /* ... */ },
};
```

| 字段 | 类型 | 说明 |
|------|------|------|
| `name` | `string` | 插件名；省略时以 `plugins.json` 条目 target 的 id 兜底 |
| `inject` | `string[] \| object` | 依赖的服务名（**数组或对象**；字符串形式不被支持）。**无静态白名单**：服务依赖由 Cordis 原生等待——未提供的服务让 fiber 停在 `PENDING`；启动装配允许先挂的依赖方等待清单后方 provider（`ctx.provide` / `Service`）提供后自动唤醒；全部挂载后仍 `PENDING` 的 fiber 记 error、移除并 dispose（不阻断其余插件）；管理面热挂默认拒绝 `PENDING`（直接清理） |
| `Config` | StandardSchema | 可选 config 校验器：Cordis 在初次 `ctx.plugin(exported, config)` 与 `fiber.update(config)` 同一条路径上校验/归一化；不声明时清单 `config` 原样透传 |
| `apply` | `(ctx, config) => void` | 插件主体。路由 scope 绑定调用方 fiber：**推荐在 apply 内调用 `ctx.server.route()`，也支持异步/回调中注册**；不再有「apply 同步窗口」硬约束 |

内建后端服务：`server` / `db` / `modules` / `paths` / `manifest` / `assembly`。插件间依赖：provider 在 `apply` 内 `ctx.provide(name, value)`（或以 Cordis `Service` 子类提供），依赖方在 `inject` 声明该名字即可；清单条目的 `provides` 可保留但不再参与任何白名单校验。

`inject` 可省略；loader 包装会自动确保 `server` 依赖（用于绑定路由 scope），其余服务依赖仍需按实际使用声明。前端 `inject` 按实际使用声明 `ui` / `api` / `state`。

**自包含约束**：本文件与同目录兄弟模块只能 `require` Node 内置模块、同目录相对模块，或使用 `ctx` 注入服务；不得 `require` 项目内 `server/`、跨目录相对路径或 npm 包（`plugin-isolation.test.js` 守门）。

### 2.2 `ctx.server`

```js
ctx.server = {
  app,                                 // y-router 实例（createApp 产物）
  multer,                              // 打包内置的 multer 中间件（外置插件不能 require npm 包）
  multerVersion,                       // multer 版本号字符串
  route(cb),                           // 注册进调用方 fiber 的路由 scope
  log(...args),                        // 等价 serverLog：log(msg, "info"|"warn"|"error") 或 log(...args)
  sendFile(req, res, filePath),        // 发文件（no-cache + ETag/Last-Modified + 304）；成功 true / 失败 false
  drainScope(name, opts), resumeScope(name), removeScope(name), // 生命周期（装配器/管理面使用）
};
```

**`route(cb)`**：`cb = (scope, { db, serverLog, dataDir }) => void`。

| 参数/成员 | 说明 |
|-----------|------|
| `scope` | 路由注册面，与 Express app 同面：`scope.get/post/put/delete/all(path, handler...)`、`scope.use(path, handler...)`；handler 为 Connect 风格 `(req, res, next)`，支持中间件数组与 4 参错误处理 `(err, req, res, next)`；`scope.use` 只接受函数（中间件数组），不接受子路由器对象（子路由器挂载仅在根 `app` 支持） |
| `db` | 即 `ctx.db` 服务（`get` / `init` / `exists` / `sql` / `define`…） |
| `serverLog` | 结构化日志函数：`serverLog(msg, level?)`，level 可为 `"error"` / `"warn"` 等 |
| `dataDir` | 数据目录绝对路径（`resource/` 的解析结果，便携模式随 env 变化） |

**scope 语义**（理解热插拔的关键）：

- **归属由调用方 fiber 推导**：loader 包装的插件在 `apply` 开头绑定稳定名 `plugin:<id>`；未经包装直接 `ctx.plugin` 的插件自动取 `plugin:auto:<fiber.uid>`；父级 fiber 的绑定可被子插件继承。子插件继承父 scope 时卸载只移除自己登记的层（`removeOwnerLayers`），父 scope/兄弟层不受影响。
- 首次在该 fiber 注册时经 `ctx.effect` 挂清理；fiber dispose → `removeScope` **物理删除**该 scope 全部 layer（后续请求立即 404），不是逻辑屏蔽。`route()` 支持在 `apply` 内同步注册，也支持异步/回调中稍后注册——仍归属发起调用的插件 fiber。
- 卸载前执行**请求排空**：该 scope 标记 draining → 命中其路由的新请求得到 `503 {"error":"plugin <id> is reloading"}` + `Retry-After: 1`（HEAD 无体）→ 在飞请求全部完成后才 dispose（超时 `Y_STAGE_DRAIN_TIMEOUT_MS`，默认 15000ms，强制降级并告警）。
- **微窗口拦截**：重挂/Config 更新间隙（层已 `removeScope` 而 `resumeScope` 尚未执行）命中该 scope 原路由模式的请求也返回 503（`Retry-After: 1`），不会落 404；`resumeScope` 清除 draining 与模式快照。
- **tail 层**：404/错误兜底（`server/routes/index.js` 的 `handle404`/`handleErrors`）注册在 `router.tailLayers`，永远在主层（含热重挂的插件层）之后分发——不再存在「新路由层被旧 404 抢先」或需要搬层的问题；`/api/modules` 顺序由 `ctx.modules` 首见序墓碑保持。
- 同一插件的管理操作（toggle / reload / setConfig）按 id **promise 链串行化**：并发操作不会交错出"三态不一致"；`toggleFront` 使用独立串行键 `"__front__"`。

**禁止事项**：`scope.use(fn)`（无路径中间件）——排空按路径模式拦截，pathless 层无锚点（当前内核已防御：pathless 层不参与模式快照，但作为约定仍禁止）。

### 2.3 `ctx.db`

```js
ctx.db = {
  define(defs),          // defs: [{ name: string, defaultValue: any(JSON 可序列化) }]；自动绑定调用方 fiber
  get(name), init(name, defaultValue), exists(name),
  sql(q, params),        // 原生 SQL 查询
  definitions(),         // 内置 + 已登记定义（同名后注册覆盖内置）
  initialize(),          // 引擎创建 + 全部定义物化 + 一次性 JSON→SQLite 迁移（幂等；装配器统一调用）
  ready,                 // 引擎/定义物化是否完成（boolean）
  onReady(fn),           // 就绪回调：已就绪立即执行；未就绪入队，initialize 后执行
  manager,               // 底层 dbManager（测试/--test 用）
};
```

| API | 参数 | 返回/行为 |
|-----|------|-----------|
| `define(defs)` | `[{ name, defaultValue }]`（`defaultValue` 可为任意可 JSON 序列化的值） | 声明模块数据库（登记进 `DbService`，归属调用方 fiber）。`INSERT OR IGNORE` 幂等；默认值**不覆盖**已有数据。装配期引擎未就绪只登记，由 `initialize()` 统一物化；**热挂（`ready` 后）立即 `materializeDefinition` 物化**。插件卸载时注销本 fiber 登记的定义（同名后注册 owner 不被误删），**SQLite 数据保留** |
| `onReady(fn)` | 回调函数 | 启动期数据库操作的表达方式：`ready` 后立即同步执行，否则排队在 `initialize()` 完成后执行；回调可返回 cleanup（随调用方 fiber 回收）。排队回调由 `initialize()` 逐个捕获，单个抛错只记日志；已就绪路径直接执行 `fn()`，异常向调用方抛出 |
| `get(name)` | 数据库名 | lowdb v1 兼容对象：`getState()` / `setState(obj)` / `write()` / `defaults(def)` / `get(path)` / `set(path, val)` / `has(path)` 可用；`get(path)` 返回链式节点，支持 `.push(item)` / `.remove(predicate)` / `.write()`（`.set().set().write()` 为合法用法；不存在 `push(path, val)` 顶层方法） |
| `init(name, defaultValue)` | 数据库名 + 默认值（缺省 `{}`） | 返回 lowdb 兼容的**内存对象**；不存在时仅在内存中以默认值初始化，不自动写入 SQLite `docs` 行；需要持久化请使用 `define`，或修改后显式 `write()` |
| `sql(q, params)` | SQL 语句 + 参数 | 直查 SQLite |
| `exists(name)` | 数据库名 | 是否已存在 |
| `definitions()` | — | 内置 10 库 + 模块登记定义合并后的**定义数组**（同名后注册覆盖内置；元素为 `{ name, defaultValue }` 定义对象） |

存储位置：`resource/sqlite/y-stage.sqlite`（单文件，sql.js WASM 引擎，无需安装数据库）。插件停用/卸载**不删数据**。底层 `server/database.js` 仍导出 `dbManager`、`databases`、`createDbManager`、`materializeDefinition`、`openDatabase`，不再有 `registerModuleDatabases` / 全局 `moduleDatabases`。

### 2.4 `ctx.modules`

```js
ctx.modules = {
  registerPage(page),    // 注册页面元数据（自动绑定调用方 fiber，卸载自动注销）
  unregister(id),        // 显式注销（从 /api/modules 与导航中消失）
  list(),                // 当前全部页面投影（7 字段，自动补 route）
  get(id),               // 单条原始元数据查询
};
```

**`registerPage(page)`** 参数（6 个输入字段，`list()` 投影补 `route` 后共 7 个输出字段；页面元数据的**唯一来源**——旧 `modules/modules.json` 已删除，`/api/modules` 与管理页投影均由 `ctx.modules.list()` 直接生成，selfcheck A3 校验投影与顺序）：

| 字段 | 类型 | 说明 |
|------|------|------|
| `id` | `string` | 模块 id（= 目录名 = 前端组件 key） |
| `name` | `string` | 显示名 |
| `description` | `string` | 一句话说明 |
| `icon` | `string` | 图标名，必须是 `web/icons.mjs` 的 `ICON_NAMES` 成员（如 `trophy`），不是 emoji |
| `nav` | `string[]` | 出现在哪些导航页：`"index"` / `"select"` / `"games"` 的子集；`[]` 不进导航 |
| `order` | `number` | 导航内排序，小在前 |

投影时自动补 `route: "/m/<id>/"`。输出顺序 = 插件挂载顺序（即 `server/plugins.json` 顺序，与历史 `modules.json` 顺序一致）；首见 id 记入墓碑表，禁用→启用重新注册后仍回原位。**无需**再手写 `ctx.effect(() => () => ctx.modules.unregister(id))`——`registerPage` 自动登记清理，卸载时仅当当前登记 owner 仍为该 fiber 才注销（防误删后注册者）。

### 2.5 `ctx.assembly`（装配控制服务，管理面使用）

```js
ctx.assembly = {
  status(),                    // → { backend: [...], front: [...] }
  toggle(id, enabled),         // → { ok, persisted }  写清单 + 排空/挂载或卸载
  reload(id),                  // → { ok, error? }     排空 → 逐出插件目录 require 缓存 → 重挂
  setConfig(id, config),       // → { ok, persisted }  写清单 config + Cordis fiber.update(config)
  toggleFront(id, enabled),    // → { ok, persisted }  写 web/front.json（前端插件，刷新生效）
  mountPlugin(id, config, opts), unmountPlugin(id, opts), // 装配器/热挂底层入口
};
```

- `status()` 直接由 `ctx.manifest` 读清单 + `ctx.manifest.metaByTarget()` 富化：后端条目 `{ id, name, icon, kind:"plugin", enabled, mounted, error, config, label? }`，前端条目 `{ id, name, icon, enabled, kind, label?, group? }`；`label` / `group` 不再由 plugin-manager 读盘补入。
- `setConfig` 走 Cordis 原生 `fiber.update(config)`（与初次挂载共用 `Config` 校验/归一化；保持 fiber 身份、自动回收旧效果并以新 config re-apply），期间排空 scope、完成后 `resumeScope`。
- `reload` 逐出**整个插件目录**的 `require.cache`（含 `./scanner` / `./routes` 等兄弟模块）后重新 require + `ctx.plugin`。
- `persisted:false` 仅在清单文件不可写时出现（通用写权限警示）。`toggle` / `reload` / `setConfig` 按 id 串行；自保护（对 plugin-manager 自身操作一律 400）由 `plugin-manager` 插件实现，非内核特权。

### 2.6 `ctx.paths`

```js
ctx.paths = {
  resolve(),                    // → 当前 dev/portable 解析结果
  appRoot(), pluginsDir(), resourceDir(), jsonDir(), sqliteDir(),
  sqliteFile(), musicsDir(), modulesDir(),
  backendManifestPath(), frontManifestPath(),
  isPortable(), portable(),
  joinPath(...segments), safeJoin(base, ...segments), safeBasename(name), assertSafeId(id),
};
```

替代插件直接 `require("../../server/paths.cjs")` 或 `utils` 的路径/安全工具；解析规则仍由 `server/paths.cjs` 与 `server/utils.js` 经依赖注入提供（dev/portable 双模式铁门用例不变）。

### 2.7 `ctx.manifest`

```js
ctx.manifest = {
  backendPath(), frontPath(),                 // 当前解析到的清单路径（含测试改道）
  readBackend(), readFront(),                 // 解析失败 → null
  entriesOf(manifest), entryIdOf(entry),
  metaByTarget(manifest),                     // id → { label?, group? }
  mutateBackend(id, mutateEntry),             // 重读磁盘 → 只改目标条目 → 原子整包写回
  mutateFront(id, mutateEntry), persistFront(data),
};
```

清单写入为**原子写**（先写 `<file>.tmp` 再 rename；rename 失败退回直写并清理临时文件）；后端清单磁盘重读失败时退回最近一次成功快照整包写并告警，前端清单无内存快照兜底。清单是外部输入（便携形态 `plugins/` 可写），loader 仍对 id 做 slug 校验后才拼路径/require。独立单测：`server/cordis/services/manifest.test.js`。

### 2.8 HTTP 处理器环境（垫片语义）

handler 写法与 Express 子集一致，由 `server/http/shim.js` 提供。**能用与不能用的**：

| 类别 | 支持 | 说明 |
|------|------|------|
| `res` 链式 | `res.status(n).set(k,v).type(mime).json(obj).send(body).end()` | `send(string)` → `text/html; charset=utf-8`；`send(Buffer)` 保型；`redirect(url)` 带 `Vary: Accept` 协商 |
| `req` | `req.params`（**URL 解码**）、`req.query`、`req.path`（**保持原始编码**——注意与 params 的不对称是 Express 语义）、`req.originalUrl`、`req.body`、`req.headers` | `:param` 路径参数 + `*` 通配 + 尾斜杠宽容匹配 + 大小写不敏感 |
| 全局中间件 | `body-parser`（JSON，limit 5MB）→ `cors`（全局；所有 OPTIONS 由 `cors()` 返回 204，不检查 Origin）；上传中间件由 `ctx.server.multer` 提供（50MB 档，仅音乐上传路由等按需使用） | 顺序固定；`body-parser` 解析失败发生在此后的 `cors` 之前，错误响应不带 CORS 头；直接 `next(e)` |
| 错误处理 | `next(err)` → 4 参错误分发 → `handleErrors`（tail 层）返回 500 HTML 文本 `服务器出错: …` | malformed JSON → 500（`text/html`，非 JSON）；`handleErrors` 永远晚于全部主层 |
| 明确不存在 | `res.sendFile/download/cookies/render`、`express.static`；自动 OPTIONS 仅由全局 `cors()` 提供（无 `cors` 的裸 YRouter 对 OPTIONS 落 404） | 发文件用 `ctx.server.sendFile(req, res, filePath)`（含 `Cache-Control: no-cache` + ETag/304）；其余静态文件走 `static.js` / `core-module-gateway` 插件 |
| 404 兜底 | `handle404`（tail 层）返回 404 HTML 页面（标题「404 - 页面未找到」、请求 URL 与「返回首页」链接） | 纯文本 `Cannot <METHOD> <path>` 仅是无 tail 时 YRouter 的最后兜底，不是正常运行所见页面 |

### 2.9 生命周期与卸载语义

```
apply(ctx) —— 调用方 fiber 绑定 scope "plugin:<id>"（未包装则自动 plugin:auto:<uid>）
  └─ ctx.server.route() 注册（同步或异步均可，始终归属调用方 fiber）
  └─ ctx.db.define() 登记定义（归属调用方 fiber；ready 后立即物化）
  └─ ctx.modules.registerPage() 登记页面（归属调用方 fiber）
  └─ ctx.db.onReady(fn) 入队（initialize 后执行）或立即执行
停用（toggle off）
  ├─ 标记 draining：命中本插件路由的新请求 → 503 + Retry-After: 1
  ├─ 等在飞请求归零（Y_STAGE_DRAIN_TIMEOUT_MS，默认 15000，超时强制降级并 warn）
  └─ dispose（cordis effect 逆序回收：路由 removeScope、定义注销、页面注销、onReady 出队）
     → scope 路由物理移除 → 后续 404（正确语义）；SQLite 数据保留
热重载（reload，真实文件改盘）
  └─ 排空 → dispose → 逐出插件目录 require 缓存 → 重新 require + ctx.plugin
     → 间隙微窗口内原路径请求 503（而非 404）→ finally resumeScope
改 config（setConfig）
  └─ 排空 → fiber.update(config)（Cordis Config 校验/归一化 + 同 fiber 重启 re-apply）
     → 间隙微窗口 503 → finally resumeScope
```

约束：同一插件对象重复 `ctx.plugin()` 会叠加 fiber（cordis K2）——loader 已防，插件作者无需处理但**不要在模块顶层做有副作用的单例注册**；`fiber.dispose()` 是异步的（K6），loader 全程 await。

---

## 3. 前端插件 API

### 3.1 导出契约

```js
export default {
  name: "my-feature-front",     // string，可省略
  inject: ["ui", "api"],        // 只能是数组或对象；前端内建服务 ui / api / state
  apply(ctx) {
    ctx.ui.register({ key: "my-feature", component });
  },
};
```

- **`key` 必须 = 模块 id**：内核装配完成后按 `location.pathname` 解析出的 id 调 `ui.render`，key 不匹配则页面显示"插件未启用"占位
- `inject` 只能是数组或对象（cordis rc.9 不支持字符串形式）；服务依赖由 Cordis 原生等待：未提供的服务让 fiber 停在 `PENDING`，`assemblePage` 在挂载后检测 `PENDING` → 解析未满足的 inject、`dispose` 该 fiber 并把错误计入 `errors`，继续后续条目
- 插件文件**不要 import 内核**（`/web/kernel.js`）或任何 Node 模块；需要拆分就用同目录相对 import（`./view.js`）
- 前端内核服务 `ctx.ui` / `ctx.api` / `ctx.state` 均为 Cordis `Service` 类（`web/ui.mjs` / `api.mjs` / `state.mjs`），注册类 API 自动绑定调用方 fiber

### 3.2 `ctx.ui`

```js
ctx.ui = {
  // ---- 页面表（kernel 按 URL 自动渲染；key 必须 = 模块 id）----
  register({ key, component }),
  unregister(key),
  render(key, meta, container),
  // ---- 组件表（P11：页面显式取用，永不被 kernel 自动渲染）----
  registerComponent(name, factory),
  unregisterComponent(name),
  component(name),        // → factory | null
  listComponents(),       // → string[]（插入序快照）
  // ---- 生命周期 ----
  dispose(),              // 卸载当前渲染（cleanup + current=null，幂等，不清注册表）
};
```

| API | 参数 | 行为 |
|-----|------|------|
| `register` | `key: string`；`component: (el, meta, ctx) => cleanup \| void` | 注册页面组件，记录调用方 fiber 为 owner 并登记 `ctx.effect`（卸载自动注销，仅当当前登记 owner 仍为该 fiber）。`el` = 容器元素（`#plugin-root`）；`meta` = front.json 条目的 `config`（缺省 `null`）；`ctx` = 前端 Context（`ctx.on/emit` 可用） |
| `unregister` | `key` | 注销页面；若该 key 正是当前渲染：先调其 cleanup，再清空容器 |
| `render` | `key, meta, container` | 未注册 → 渲染占位 `<div class="plugin-placeholder">插件未启用…</div>`；重复 render **先调用旧 cleanup**（cleanup 异常被捕获上报）。调用 `component(...)` 本身不捕获异常：直接调用 `ctx.ui.render` 时组件抛错会同步向上抛出；浏览器整页入口由 `web/kernel.mjs` 的 `assemblePage` 顶层捕获，渲染「插件界面渲染失败，请刷新页面重试」占位并记录日志 |
| `registerComponent` | `name: string`（建议 kebab-case）；`factory: (hostEl, props, ctx) => cleanup \| void` | 注册组件工厂，记录 owner 并登记 `ctx.effect`；同 name **后注册覆盖先注册**；name 非字符串/空串或 factory 非函数 → 抛错。主题插件用 `theme:<id>` 前缀名（主题管理页按该前缀枚举发现主题卡，见 1.5） |
| `unregisterComponent` | `name` | 显式注销组件工厂（`components.delete(name)`） |
| `component` | `name` | 返回工厂本体；未注册或非字符串名 → **`null`**（调用方据此优雅降级，不抛错） |
| `listComponents` | — | 已注册组件名的**插入序快照**（防御性拷贝，调试/管理页/单测断言用） |
| `dispose` | — | 卸载当前渲染（调用 cleanup、`current=null`，异常上报不阻断）；幂等；不触碰注册表 |

**两张表互不覆盖**：页面表 key = 模块 id（kernel 按 URL 查表 render），组件表 name 自由命名、**永不被 kernel 自动渲染**。生命周期由 Cordis fiber 驱动：插件 fiber 卸载时自动注销其页面/组件登记（仅当当前登记 owner 匹配）；被注销的页面若正是当前渲染，先 cleanup 再清空容器。`ctx.ui.dispose()` 只卸载当前渲染；`assemblePage` 返回的 `dispose()` 会先 `ctx.ui.dispose()` 再逆序释放已挂 fiber。

**cleanup 契约**：返回的函数在"同容器再次 render"或"unregister 当前 key"时被调用（抛错被吞并 console.error，不阻断新渲染）。事件监听一律 `addEventListener(type, handler, { signal })` + `AbortController`，cleanup 里 `abort()`；定时器/rAF/audio 也应在 cleanup 中清理。组件实例的 cleanup 由取用方持有与释放（见 3.8 的 `mountFromConfig`）。

### 3.3 `ctx.api`

```js
ctx.api = {
  get(path),            // → Promise<解析后的 JSON>
  post(path, body),     // body 自动 JSON.stringify + Content-Type
  del(path),
};
```

- `path` 一律 **origin 相对路径**（`/api/...`）——部署到任意端口/域名无需改代码；默认从站点根路径发起请求，挂在子路径下需反向代理或部署时注入 base（`ApiService` 支持 `deps.base`）
- 非 2xx：抛 `Error`，`err.status` 为状态码（错误文案含响应体前 200 字符；前端按需 try/catch）
- 响应优先按 JSON 解析，失败回退原文（**string**，如纯文本「保存成功」）；`ApiService` 测试可经 `deps.base` 注入前缀
- `post(path, body)` 省略 `body` 时默认发送 `{}`

### 3.4 `ctx.state`

```js
ctx.state = {
  get(key),          // → any
  set(key, val),     // 广播 ctx.emit("state:changed", { key, val })
};
```

跨插件内存键值（`StateService`，仅内存态，刷新即清空；持久化走双写模式）。`set` 时经安装期 root ctx 广播，监听：`ctx.on("state:changed", (payload) => {...})`。

### 3.5 事件

| 事件 | 载荷 | 时机 |
|------|------|------|
| `kernel:ready` | `{ moduleId }` | 全部插件挂载完成、`ui.render` 之前 |
| `state:changed` | `{ key, val }` | `ctx.state.set` 时（经 root ctx 广播） |
| `plugins.updated` | 装配快照 | 后端管理操作成功后（`ctx.emit("plugins.updated", status())`，预留事件，当前无前端订阅者） |

### 3.6 页面结构（`index.html`）

最小形态：

```html
<body>
  <div id="plugin-root"></div>
  <script type="module" src="/web/kernel.js"></script>
</body>
```

三种形态：

1. **全组件**：页面内容全部由 component 构建（适合简单页面）
2. **静态骨架 + 绑定**（复杂页面推荐，参考 `modules/drag/`）：HTML 写完整骨架与 CSS 引用，component 只绑定既有 DOM（用 `document.getElementById`）并渲染动态内容——样式零回归
3. **多页面模块**（参考 `modules/moving-sth/`）：每个 HTML 都含内核标签，component 内按 DOM 标记分发（如 `#settings-form` → 设置页逻辑），`front.json` 只需一条

模块 id 解析规则（`web/loader.mjs` 的 `moduleIdFromPath`）：`/m/<id>/…` → `<id>`；`/` 与 `/index.html` → `home`；其余 → null（不装配）。

**DOM 文本读取纪律**：从页面 DOM 读取纯文本业务数据（选手名、技能名、计数等）一律用 `textContent`，不要用 `innerText`——`innerText` 依赖渲染布局，祖先刚从 `display:none` 切回（如退出 `body.battle-mode` 的同一帧）可能返回空串。`battle-group1` / `battle-group1-2` 曾因此在「退出比赛模式后立即点选胜者」时误报「选手名称无效」或写出空胜者；`innerText` 仅用于确需当前渲染文本的展示/测试断言场景。

### 3.7 图标基座 `web/icons.mjs`

全项目 UI 图标的唯一来源：Tabler Icons 的本地内置子集（MIT，`@tabler/icons` v3.46.0 outline，构建期一次性提取，运行期零依赖、无 CDN、无网络请求）。来源与许可全文见仓库根 `THIRD-PARTY-NOTICES.md`。

```js
import { icon, iconEl, ICON_NAMES } from "/web/icons.mjs";
```

| API | 参数 | 返回/行为 |
|-----|------|-----------|
| `icon(name, opts?)` | `name` 图标名；`opts = { size?, class?, stroke?, label? }` | 内联 SVG **字符串**。`size` 默认 20、`stroke` 默认 1.75（非法/非正数回退默认）、`class` 追加且基础类 `y-icon` 恒保留。**未知名字返回 `""`**（占位安全，不抛错） |
| `iconEl(name, opts?)` | 同上 | 真实 `SVGElement`（经 `<template>` 构造）；无 DOM 环境（node 单测）或未知名字返回 `null` |
| `ICON_NAMES` | — | 已内置图标名（冻结数组，当前 65 枚，字典序）；模块 `icon` 字段必须取自这里 |

无障碍语义：`label` 有值 → `role="img"` + `aria-label`（图标是唯一语义来源时用）；无值 → `aria-hidden="true"`（装饰性，旁边已有文字说明）。`label` / `class` 中的引号与尖括号会被属性转义。

```js
import { icon, iconEl } from "/web/icons.mjs";

// ① 装饰性图标（旁边有文字）——不停用屏幕阅读器
btn.innerHTML = `${icon("plus", { size: 18 })}<span>新增选手</span>`;

// ② 图标即唯一语义——必须给 label
cell.append(iconEl("trash", { label: "删除该行" }));

// ③ 颜色跟随父元素（stroke="currentColor"，无需在 JS 指定颜色）
statusEl.innerHTML = icon("circle-check", { size: 16 }) + " 已保存";
```

约定与边界：

- **禁止新增 emoji 图标**，**禁止在模块内自建图标字典或内联复制 SVG path**——图标只有 `web/icons.mjs` 一份事实来源。CSS 伪元素 `content:"…"` 无法承载图标，改由真实 DOM 节点（`icon()` 输出）承载。
- **缺失图标**：把准确的 Tabler path 追加进 `web/icons.mjs` 的 `ICON_PATHS`（键自动并入 `ICON_NAMES`），然后跑 `node web/icons.test.js`；该测试校验需求清单、SVG 统一规格、边界行为，并扫描 `modules/**` 中引用本基座的文件、报告缺失图标名。
- 模块元数据只在 `ctx.modules.registerPage({ icon })` 声明（单一来源）；`icon` 填 `ICON_NAMES` 成员图标名（见 2.4）。

### 3.8 L1 共享资产与页面装配器（P11）

**L1 分层**：纯函数/纯样式共享资产（与 `web/icons.mjs` 同级）——无生命周期、不进清单、可直接 import（origin 相对路径），必须配 `*.test.js`。新增功能默认自包含于本模块；L1 共享资产只做维护性修改，且必须同步其同名测试并复跑 `node server/run-unit-tests.js` 与 `node scripts/endpoint-diff.js --compare`。

| 资产 | 导出 | 说明 |
|------|------|------|
| `/web/lib/random.mjs` | `shuffle(arr, rng?)`、`pickN(arr, n, rng?)`、`pickOne(arr, rng?)` | 等概率随机（`shuffle` 为 Fisher–Yates，**替代有偏的 `sort(() => Math.random() - 0.5)`**）；`shuffle` / `pickN` 返回新数组，`pickOne` 返回选中的单个元素（`pickOne([])` → `null`）；三者均不改入参，入参非数组按空数组处理（不抛错）；`rng` 默认 `Math.random`（注入固定序列可做确定性测试）；`pickN` 长度 = `min(max(floor(n),0), arr.length)` |
| `/web/lib/persist.mjs` | `createPersistence(deps)`、`createMemoryStorage()` | 教程 §8 双写持久化模板的依赖注入实现（`key` 必填）；`deps = { key, storage?, api?, endpoint?, clearEndpoint?, initNewGame?, isValid?, now?, onError? }` |
| `/web/lib/undo.mjs` | `createUndoStack(opts?)`、`MAX_HISTORY`（= 50） | 撤销快照栈：`push/undo/peek/canUndo/size/clear/toArray/load`；超上限丢最旧（FIFO），快照按引用保存 |
| `/web/lib/timers.mjs` | `createTimerRegistry(deps?)` | 一次性定时器登记表：`later(fn, ms)` 登记即跟踪、回调执行后自动出表；`clear/clearAll/dispose/size` 可用，`dispose()` 后新登记返回 `null`（卸载后迟到登记安全拒绝）；setTimeout/clearTimeout 可注入 |
| `/web/lib/body-class.mjs` | `createBodyClassRef({ className, document? })` | body class 引用计数：`acquire()` 计数 0→1 加类、`release()` 归零摘类（多实例共享时最后一个退出者才移除）；返回 `{ acquire, release, count }` |
| `/web/lib/reactive.mjs` | `loadReactive()`、`createReactiveScope(init)`、`mountReactiveSafe(host, { template, scope }, deps?)` | 状态驱动管理/表单页的响应式封装：按需加载本地 vendor，`mountReactiveSafe` 同步返回 cleanup（幂等 + 晚到挂载守卫）；**仅用于响应式管理页，不用于动画 / audio / 计时器驱动的赛制页**；node 单测通过 `deps` 注入 fake，不加载 vendor |
| `/web/components/grid.css` | `.grid-cards` / `.grid-flow` / `.grid-split` / `.card` | 布局原语：**零媒体查询**（`repeat(auto-*, minmax(min(<阈值>,100%),1fr))` 按容器宽度连续自适应）；`.grid-cards` 用 auto-fill（卡片尺寸一致）、`.grid-flow` / `.grid-split` 用 auto-fit（少卡片时撑满） |
| `/web/components/compose.mjs` | `mountFromConfig(spec)` | 页面组件装配器（见下） |

`createPersistence` 返回 `{ load, save, reset }`（均返回 Promise；注入的 storage / fetch 失败被捕获并体现在返回值中，自定义钩子 `isValid` / `initNewGame` / `now` 等自身抛错不在兜底范围内）：

- `load()` → `{ data, source }`，`source: "server" | "local" | "new" | "none"`；恢复链 server → localStorage → `initNewGame`
- `save(data)` → `{ local, remote }`（两端各自是否成功）；本地先写（同步必达），远端 POST 体 = `{ ...data, lastUpdate: now() }`（`data` 为数组/原始值时按原值发）
- `reset()` → `{ local, remote }`；只清两端存档、不重建状态
- 默认行为：`storage` 取 `globalThis.localStorage`（不可用则内存兜底）；`api` 和 `endpoint` 未同时提供时不做远端恢复/保存（`remote:false`）；未提供 `clearEndpoint` 时 `reset()` 只清本地；`api` 需实现 `get(path)` / `post(path, body)`（通常直接传 `ctx.api`），重置以 `POST` 调 `clearEndpoint`

**`mountFromConfig(spec)`** —— 消除页面插件里"读 front.json config → 查 `ctx.ui.component` → 挂到 `data-slot` 宿主 → 收集 cleanup"的重复样板：

```js
import { mountFromConfig } from "/web/components/compose.mjs";

const mounted = mountFromConfig({
  el,               // 页面根容器（#plugin-root）
  meta,             // front.json 中该页面条目的 config（可 null）
  ctx,              // 前端 ctx（内部只用 ctx.ui.component(name)）
  label,            // 日志前缀，如 "music-draw"（warn/error 消息带 [label]）
  defaultSlots,     // 缺省插槽表 { "<组件名>": "[data-slot=x]" | [sel, ...] }；清单 config.slots 覆盖/追加
  runtimeProps,     // 可选：运行时 props，按组件名索引（对象 = 单/共用；数组 = 多实例按下标）
  names,            // 可选：只装配这些组件（与推导出的 compose 取交集、保持其顺序；[] = 本页零装配）
});
// → { cleanups, mountAll(), cleanup() }
```

| 返回成员 | 语义 |
|----------|------|
| `cleanups` | 已实例化组件的 cleanup 数组（按挂载顺序；调用方也可自行 push 页面 cleanup） |
| `mountAll()` | 执行一次装配循环（构造时已自动执行一次）；**非幂等**：重复调用会在同一宿主再建一个实例并追加 cleanup，旧的监听、`body` class 等副作用需先 `cleanup()` 释放，**切勿当作"重渲染"使用** |
| `cleanup()` | **逆序**调用 cleanups 并清空；单个抛错不影响其余（console.error 上报，不向外抛） |

清单声明语义（`meta`，即 front.json 页面条目的 `config`）：

| 键 | 值 | 语义 |
|----|----|------|
| `compose` | `["music-player","draw-machine"]` | 需要装配的组件名，**顺序 = 挂载顺序**；缺省 = `Object.keys(slots)` |
| `slots` | `{ "<组件名>": "[data-slot=x]" \| ["sel1","sel2"] }` | 宿主选择器（**键 = 组件名**）；数组 = 多实例。`slots = { ...defaultSlots, ...meta.slots }`——模块缺省表兜底，清单可覆盖/追加 |
| `components` | `{ "<组件名>": { …props } \| [{ … }, …] }` | 静态 props；数组 = 多实例按下标一一对应，对象 = 所有实例共用 |

- 宿主查找顺序：`el.querySelector(selector) || document.querySelector(selector)`
- props 优先级：静态 props < 运行时 props（浅合并）；多实例按**实例下标一一对应**取（`propsAtIndex` 语义）
- 只有 `factory(host, props, ctx)` 返回函数才入 cleanups
- `names` 诊断：不在 compose/slots 推导结果中的名字逐条 warn `[<label>] names 中的组件 "<name>" 不在 compose/slots 中，已忽略` 并忽略（不装配、不查组件表）；`names: []` = 本页零装配且零告警（movement-teaching 记录页/设置页依赖此路径），缺省 `names` 或非数组畸形值均不过滤、零告警
- **`compose: []` ≠ 零装配**：`meta.compose` 缺省**或显式 `[]`** 都按缺省处理（`slots` 非空时装配全部 slots，并 warn）；本页零装配请在页面调用 `mountFromConfig` 时传 `names: []`
- 组件自带样式：`style.css` 属**可选兜底外观**（组件不自带 `<link>`）——需要组件独立外观、或宿主页无对应 CSS 时，由页面显式引入 `<link rel="stylesheet" href="/m/component-<名>/style.css">`；未引入不影响功能，组件与页面共用既有类名（如 `battle-overlay` / `rolling` / `selected`），现有 8 个接入页的外观均由各自页面 CSS 提供

**优雅降级（装配器自身的畸形输入不抛错）**：`ctx.ui.component(name)` 未注册（组件被 `enabled:false` 禁用）→ factory 为 null → warn 后跳过该组件（插槽留空），页面其余部分照常工作；槽位未声明、宿主不存在、选择器非法（非字符串 / DOM 拒收）、`meta` / `slots` / `components` / `runtimeProps` 畸形（null、数组、原始值）一律 warn 后跳过或按空表降级。组件工厂 `factory(host, props, ctx)` 自身抛错**不**被吞掉（**向上传播**，降级归调用方），以免掩盖组件真实缺陷；抛出前已挂载实例会被逆序清理（失败即整体回滚），原错误原样上抛。

**组件纪律（P11 实战教训）**：监听传 `{ signal }` + AbortController；`body` class 成对增删（多实例共享时引用计数）；禁模块级可变状态（多实例串台根因）；宿主 audio 只 pause/归零、不删除；`[data-slot]` 宿主置于 `opacity:0` 祖先之外；`config` 只放静态值；**组件不得 import 其他组件**（禁用会级联崩溃）。

参考实例：单实例 `modules/drag/front/plugin.js`、多实例 `modules/music-draw/front/plugin.js`、条件装配 `modules/movement-teaching/front/plugin.js`（`names` 传 `[]` 表达"本页零装配"）。

---

## 4. 结构参考

### 4.1 两份装配清单与页面元数据

**`server/plugins.json`**（后端装配，顶层 `{ plugins: [...] }`；未知顶层字段透明）：

```json
{
  "plugins": [
    { "target": "modules/drag", "enabled": true,
      "config": { "totalCount": 12 },
      "label": "Drag 式比赛" }
  ]
}
```

| 字段 | 必填 | 说明 |
|------|------|------|
| `target` | ✔ | `"modules/<id>"` |
| `enabled` |  | 默认 true；`false` = 不挂载（路由/页面 404，SQLite 数据保留） |
| `config` |  | 透传为 `apply(ctx, config)` 第二参（声明了 `Config` schema 时由 Cordis 校验/归一化；初次挂载与 `fiber.update` 同路径）。**现状**：当前内置后端插件均未声明 `Config` 或读取第二参，后端清单也没有 `config` 项；管理页保存 config 只会写盘并按 Cordis 机制重放 `apply`，不保证产生业务效果。当前实际消费的静态配置在 `web/front.json` 的页面条目 `config`（管理页不编辑这些前端 config） |
| `label` |  | 可选中文名（插件管理页显示与搜索命中；显示优先级为 `label` → 插件注册的 `name` → id；如 music-library 的「音乐库（扫描 / 上传 / 回收）」）；由 `ctx.manifest.metaByTarget()` 汇总、`ctx.assembly.status()` 直接输出 |
| `provides` |  | 旧字段：可保留但**不再有校验/白名单作用**；插件间服务依赖一律用 Cordis `ctx.provide` + `inject` |

**`web/front.json`**（前端装配，顶层 `{ plugins: [...] }`；未知顶层字段透明）：

```json
{
  "plugins": [
    { "target": "modules/drag", "enabled": true,
      "config": { "keepBg": true },
      "pages": ["drag", "performance"] },
    { "target": "modules/component-draw-machine", "enabled": true,
      "kind": "component", "label": "抽签机",
      "pages": ["drag", "music-draw", "movement-teaching"] }
  ]
}
```

| 字段 | 说明 |
|------|------|
| `enabled` | 默认 true（省略即启用）；`false` = 不 import，**前端代码不下载**（效果等同没有该 script） |
| `config` | 作为 `component(el, meta)` 的 `meta` 传入；页面条目用它声明组件装配（`compose` / `slots` / `components`，见 3.8） |
| `pages` | 可选；覆盖默认的"target 即本模块页"匹配，用于跨页插件。注意：字段缺省才是匹配自身；脚手架 `--component` 省略 `--pages` 会写入 `pages: []`，该组件不会被任何页面加载，需补真实页面 id |
| `kind` | 省略默认 `null`；组件类插件填 `"component"`——既是分类标记，也是服务端放行 `/m/component-*/**` 静态资源的**白名单依据**（`core-module-gateway` 插件的 `resolveComponentDir` 要求 `kind === "component"` 且 `enabled !== false`，fail closed；见 1.4） |
| `label` | 可选中文名（插件管理页显示与搜索命中；显示优先级为 `label` → 插件注册的 `name` → id）；由 `ctx.manifest.metaByTarget()` 汇总、`ctx.assembly.status()` 直接输出；前端 toggle 写回整包保留未知字段 |
| `group` | 仅主题组核心条目：`{ "name": "组显示名", "members": ["成员插件id", …] }`——name 为插件管理页组卡显示名（缺省回退组 id）；members 为显式成员声明，会并入「启用/禁用整组」实际操作的成员集合（同时保留 `component-<组id>-` 命名约定自动发现的成员；清单中不存在的 id 跳过）。`label` 与 `group.name` 为展示用途，`group.members` 具有行为语义 |

组件类插件条目**只存在于 `web/front.json`**（不进 `server/plugins.json`、不进导航）；组件目录含 `index.html` 也无意义——kernel 不会自动渲染组件名。

**页面元数据（无独立清单）**：唯一来源是后端插件 `apply` 内的 `ctx.modules.registerPage({ id, name, description, icon, nav, order })`；旧 `modules/modules.json` 已删除，脚手架也不再生成/追加页面元数据清单。`icon` 为 `web/icons.mjs` 的 `ICON_NAMES` 图标名。

**来源与 Flush**：`ctx.manifest` 服务统一负责清单路径解析、读写、`metaByTarget` 富化与原子写（临时文件 + rename）；`Y_STAGE_PLUGINS_DIR` / `Y_STAGE_RESOURCE_DIR` 注入时即 `plugins/` 下真实文件。

损坏容错：后端清单读取失败/缺 `plugins` 数组 → 不挂载任何插件（记录 error，服务器仍可启动）；`mutateBackend` 磁盘重读失败 → 退回最近一次成功快照整包写并告警；前端清单获取/解析失败 → 按空清单装配（页面渲染占位，不白屏）。

### 4.2 `/api/modules` 投影结构

```json
{ "id": "drag", "name": "Drag式比赛", "description": "对阵树式四强双败赛",
  "icon": "trophy", "nav": ["select"], "order": 15, "route": "/m/drag/" }
```

固定 7 字段、顺序 = 插件挂载顺序 = `server/plugins.json` 顺序（与历史 `modules.json` 顺序一致）；`ctx.modules` 首见序墓碑保证禁用→启用后回到原位置（插件注册按 id 原位覆盖，不沉底）。

### 4.3 `/api/plugins` 快照结构（管理页数据源）

```json
{ "backend": [ { "id", "name", "icon", "kind": "plugin", "enabled", "mounted", "error", "config", "label?" } ],
  "front":   [ { "id", "name", "icon", "enabled", "kind", "label?", "group?" } ] }
```

- 后端条目 `kind` 恒为 `"plugin"`（已无 legacy 分类）；`name`/`icon` 来自 `ctx.modules.get(id)`（缺省回退 id / `"puzzle"`）；`enabled` 为清单 `enabled !== false`；`mounted` 表示 supervisor 当前持有 fiber；`error` 为该插件最近一次挂载/操作错误。
- 前端条目的 `kind` 为可选分类元数据：组件类插件为 `"component"`，普通页面条目为 `null`。
- `label` / `group` 是可选清单展示元数据：`ctx.manifest.metaByTarget()` 从两份清单直接汇总，`ctx.assembly.status()` 输出即含它们——**plugin-manager 后端不再读盘补字段**。管理页据此显示中文名与主题插件组。
- 便携模式（`Y_STAGE_PLUGINS_DIR` / `Y_STAGE_RESOURCE_DIR` 环境变量注入）下清单即 `plugins/` 目录真实文件，写操作 `persisted: true`。

---

## 5. 错误语义与边界

| 场景 | 行为 |
|------|------|
| 后端 inject 含未提供的服务 | fiber 停在 `PENDING`（不阻塞其他插件）；启动装配允许清单后方 provider 提供后自动唤醒；全部挂载后仍 `PENDING` → 记 error、从已挂集合移除并 dispose，其余插件照常 |
| 管理面热挂（toggle 启用/reload/config 挂载）遇到 `PENDING` | 默认不允许 `PENDING`：立即 dispose 并返回错误「inject 的服务未提供」 |
| `apply` 抛错 | 挂载失败记入 errors / `supervisor.errors`，该 fiber 已注册的 effect 被回收（路由/定义/页面随之清理），其余插件继续装配 |
| 前端插件 import 失败 / apply 抛错 | errors 收集，继续装配后续插件；页面渲染占位 |
| 前端插件 inject 未满足 | `assemblePage` 检测 `PENDING` → 解析未满足服务名、dispose、记入 errors；继续后续条目 |
| 页面 component 抛错 | `ctx.ui.render` 不捕获，同步向上抛出；正常整页入口由 `web/kernel.mjs` 的 `assemblePage` 顶层捕获 → 渲染「插件界面渲染失败，请刷新页面重试」占位并记录日志（不是未注册占位）；`mountFromConfig` 中的组件工厂抛错会先逆序清理已挂实例再原样上抛 |
| 坏 JSON 请求体 | 500（4 参错误分发穷尽兜底） |
| 热重载 / Config 更新排空超时 | 强制 dispose/继续 + warn（在飞请求可能失败，有界降级） |
| 清单写盘失败（只读目录） | 响应 `persisted:false`（写权限警示由管理页展示）；不同操作的实际生效情况不同：`toggleFront` 需刷新后才生效，`setConfig` 可能重新从磁盘读到旧配置，不能假定内存态一定已更新；以状态查询/实际结果为准 |
| 端口占用 | 自动顺延到下一端口（最多 10 次），启动日志打印实际地址 |

---

## 6. 工具链与验证

| 工具 | 命令 | 用途 |
|------|------|------|
| 脚手架（页面） | `node scripts/new-module.js <id> "名称" [--server]` | 生成一对插件骨架 + 自动追加两份装配清单（页面元数据只写在 `registerPage`；`order` 由既有插件 `registerPage` 的 `order` 推算；`--server` 模板使用 `{ db, serverLog }` 新 env）。仅适用于源码工作区 |
| 脚手架（组件） | `node scripts/new-module.js <组件id> "名称" --component [--pages a,b]` | 生成组件类插件骨架（仅 `front/{plugin,view}.js` + `web/front.json` 的 `kind`/`pages` 条目；id 自动补 `component-` 前缀；与 `--server` 互斥）。省略 `--pages` 会写 `pages: []`（无页面加载），需补真实页面 id |
| 数据库回归 | `node server.js --test` | 6 项，测完自动退出 |
| 装配自检 | `node server.js --test-cordis` | 自检 v2：A1 装配零错误；A2/A2b 数据库定义基线 25 个 + 引擎已初始化；A3 `ctx.modules` 单一来源投影与顺序；A4 探针插件回收；A5.1–A5.4 Cordis 原生 inject 等待 / provider 唤醒 / PENDING 拒绝；A6.1–A6.8 管理链路（快照/group 基本检查、toggle、reload 可用性、`fiber.update` config、自保护）；A6.9.1–A6.9.8 排空端到端（在飞慢请求、503/HEAD、其他 scope 隔离、重挂新 handler、toggle off 404；**微窗口拦截由 `server/http/router.test.js` 单测覆盖**）；`--empty` 覆盖空清单 |
| 单元测试 | `node server/run-unit-tests.js` | **24 个**测试文件（server 侧 13 + web 侧 11）：server = paths / utils / http 4 / cordis services 4（modules、server、db、manifest）/ plugin-isolation / database / core-plugins；web = loader / icons / ui / kernel-lifecycle / lib 6（random、persist、undo、reactive、timers、body-class）/ components/compose |
| HTTP 行为基线 | `node scripts/endpoint-diff.js --compare` | 35 用例逐字节回放，**不重录直绿**是改动零漂移的证明 |
| 构建 / 便携 | `npm run build`、`node scripts/make-portable.js [--zip]` | 依次 vendor:petite-vue → build:kernel → build:web → build:server；便携打包产出 bundle 形态目录（外置插件自包含，music-library / core-\* 无需 app node_modules）；默认复制构建树现有 `resource/`（含本机数据库/音乐），空白包显式加 `--no-resource` |

**发布前检查单**（完整版见 `AGENTS.md` §6.8）：契约正确、inject 为数组/对象且服务真实存在、两份装配清单同步（页面元数据只在 `registerPage`）、key=模块 id、signal+cleanup、组件装配降级不崩（组件禁用时插槽留空）、后端插件自包含（无 server/ 或 npm require）、管理页可见无 error、`run-unit-tests` 24/24、endpoint-diff 35/35 全绿。

**浏览器全功能回归（2026-12-22，v6.4.0）**：全部 22 个页面零脚本错误，共 175 项交互断言通过——设置中心选手/技能/奖励 CRUD、TXT 导入与确认弹窗、音乐上传/回收、主题切换（默认/霓虹与 `data-theme-core`）、插件启停/热重载/config/主题组、抽签→抽音乐→播放/退出→选胜者→推进轮次、定时搬化棒/体态传技计时与记录查询、可视化编排（props 校验/连线/预览/保存/删除）与组合舞台运行、首页/赛制/游戏中心/排名导航及 404 兜底。响应式页面（petite-vue）需完整 Chromium/Chrome 内核支持 Comment 节点插入，音频流程需内核支持 HTMLAudio；简化/自定义无头内核缺失这些能力时会误报挂起/播放失败，必须在完整浏览器中复验。本轮同时修复了 `battle-group1` / `battle-group1-2` 退出比赛模式后立即选胜者的空名竞态（DOM 业务文本读取改用 `textContent`，见 §3.6 DOM 文本读取纪律）。

---

## 7. 稳定性备注

- cordis 锁定 `4.0.0-rc.9` 精确版本；内核 API 漂移收敛在 `server/cordis/` 内，不扩散到插件代码
- 内核实测结论（重复挂载叠加 fiber、dispose 异步、effect 逆序回收、inject PENDING、list 顺序语义等）以 `server/cordis/selfcheck.cjs` 头注释 K1-K20 为准
- 架构总览与迁移注意见 [`cordis-architecture.md`](./cordis-architecture.md)；本文与 `AGENTS.md` 第 6 章冲突时，以 `AGENTS.md` 为准；发现文档失实请直接修正并保持与实现同步
