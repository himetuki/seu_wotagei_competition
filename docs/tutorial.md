# 插件开发教程

> 《Y.StageX 手册》章节 · 面向开发者。本篇是上手导览；**API 签名、参数、清单结构、生命周期与错误语义的完整技术细节**见姊妹篇 [插件开发技术参考](./plugin-development.md)。

## 1. 心智模型

一个功能 = **一对插件 + 两份装配清单条目**（页面元数据写在插件 `registerPage` 里，不再有独立元数据清单）：

```
modules/my-feature/
├── plugin.js          # 后端插件（CommonJS）：路由 + 数据库 + 页面元数据（单一来源）
├── index.html         # 页面：静态骨架（可选）+ #plugin-root + /web/kernel.js
├── style.css
└── front/
    ├── plugin.js      # 前端插件（原生 ESM）：注册页面组件
    └── view*.js       # 组件实现（可拆多文件，同目录相对 import）
```

两份装配清单（脚手架会自动追加，**不要手改**）：

| 清单 | 作用 | 漏掉的后果 |
|------|------|-----------|
| `server/plugins.json` | 后端装配（顶层 `{ plugins: [...] }`） | 后端不挂载：路由与页面 404、`registerPage` 不生效 |
| `web/front.json` | 前端装配（顶层 `{ plugins: [...] }`） | 前端不装配：页面空白占位、前端代码不下载 |

页面元数据（导航显示名单）的唯一来源是后端插件 `apply` 内的 `ctx.modules.registerPage({ id, name, description, icon, nav, order })`，`/api/modules` 由 `ctx.modules.list()` 直接投影（顺序 = `plugins.json` 顺序）。`enabled:false` = 不挂载但数据保留；未列出 = 不挂载。纯后端功能插件只进 `server/plugins.json`；组件类插件只进 `web/front.json`。

**任务边界与默认交付**：如无特别说明，新功能只改对应 `modules/<id>/` 与必要清单条目，不改内核、共享设施或其他模块；缺图标按 §5.1 处理，L1 共享资产仅做维护性修改（须同步测试并复跑验证关口，见 §13 第 6 条）。默认交付页面模块（上述目录、两份清单）；仅被多页复用的有生命周期 UI 才做组件类插件；无页面的后端能力做纯后端插件；换肤按主题插件组交付。未明确的可选默认值沿用仓库实现既有默认（如 `enabled` 默认启用、`pages` 缺省仅匹配自身 target）；不要新增与需求无关的模块、接口或依赖。

## 2. 准备

- 能跑 `node server.js` 且控制台无 error（见[快速上手](./getting-started.md)）
- 起服后访问 `/m/plugin-manager/`，确认现有插件全部"已挂载"——这是你的基线环境
- 选定模块 id：**小写字母 + 连字符**（如 `music-draw`），它同时是目录名、页面路径、前端组件 key

## 3. 第一步：脚手架（永远从它开始）

```bash
node scripts/new-module.js my-feature "我的功能"            # 纯前端模块
node scripts/new-module.js my-feature "我的功能" --server   # 带后端（附 db + 路由模板）
```

脚手架生成一对插件骨架（含中文契约注释）并**自动追加两份装配清单条目**；页面元数据只写在 `plugin.js` 的 `registerPage`（新模块 `order` 由既有插件 `registerPage` 的 `order` 推算）。不要手写第二份元数据——清单不同步是本项目最经典的坑，用脚手架可完全避免。

## 4. 后端插件（`plugin.js`，CommonJS）

```js
module.exports = {
  name: "my-feature",
  inject: ["db", "server", "modules"],   // 数组或对象（cordis rc.9 不支持字符串）；内建服务：server/db/modules/paths/manifest/assembly
  apply(ctx) {
    // ---- 数据库：一行声明即得持久化文档（自动绑定本插件 fiber；卸载注销定义、数据保留） ----
    ctx.db.define([
      { name: "my-feature-process", defaultValue: { phase: "idle" } },
    ]);
    // ctx.db 还有 get(name) / init(name, def) / sql(q, p) / exists(name) / definitions()
    // 启动期库操作（如扫描）用 ctx.db.onReady(fn)：装配器 ctx.db.initialize() 后执行

    // ---- 路由：建议在 apply 内注册（支持异步）；一律带路径前缀；scope 随 fiber 自动回收 ----
    ctx.server.route((app, { db, serverLog, dataDir }) => {
      app.get("/api/my-feature/ping", (req, res) => res.json({ ok: true }));
      app.post("/api/my-feature-process", (req, res) => { /* 保存进度，用 db.get("my-feature-process") */ });
      // 发文件用 ctx.server.sendFile(req, res, filePath)；上传中间件取 ctx.server.multer
    });

    // ---- 页面元数据：单一来源，自动绑定本插件 fiber、卸载自动注销 ----
    ctx.modules.registerPage({
      id: "my-feature", name: "我的功能", description: "一句话说明",
      icon: "puzzle",                         // 图标名，须 ∈ web/icons.mjs 的 ICON_NAMES
      nav: ["select"], order: 50,             // nav: "index"/"select"/"games"
    });

    // 自定义清理用 ctx.effect(() => () => { ... })；
    // registerPage / db.define 已自动随 fiber 注销，无需再手写 unregister。
  },
};
```

**四条纪律：**

1. **`inject` 只能是数组或对象**，只写真实需要的服务名；未知/未提供的服务让 fiber 停在 `PENDING`（启动期可等清单后方 provider 用 `ctx.provide` 唤醒，装配收尾仍 `PENDING` 则记 error 并跳过；管理面热挂直接拒绝）。不再有静态白名单，`provides` 字段也不作校验依据
2. **插件自包含**：`plugin.js` 及同目录兄弟模块只能 `require` Node 内置模块、同目录相对模块或使用 `ctx` 注入服务；**不得 `require` 项目内 `server/`、跨目录模块或 npm 包**（否则便携包下无法解析；上传中间件用 `ctx.server.multer`）
3. 路由全部经 `app.get/post(...)` 带**路径前缀**注册——**禁止 `scope.use(fn)` 无路径中间件**（热重载排空按路径模式拦截，pathless 层无锚点）
4. 数据库名与 API 前缀保持对应（`my-feature-process` ↔ `/api/my-feature-process`）；启动期读库/扫描一律走 `ctx.db.onReady(fn)`，不要假设插件 `apply` 时引擎已就绪

## 5. 前端插件（`front/plugin.js`，原生 ESM）

```js
export default {
  name: "my-feature-front",
  inject: ["ui", "api"],                 // 数组或对象；前端内建服务 ui / api / state
  apply(ctx) {
    ctx.ui.register({
      key: "my-feature",                 // ★ 必须 = 模块 id，内核按它渲染
      component(el, meta, ctx2) {        // el = #plugin-root；meta = 清单条目 config
        const controller = new AbortController();
        el.innerHTML = `<section class="my-feature-page">
          <button id="my-feature-btn">点我</button>
        </section>`;
        el.querySelector("#my-feature-btn")
          .addEventListener("click", onClick, { signal: controller.signal });

        return () => controller.abort(); // cleanup：重渲染/卸载前被调用
      },
    });
  },
};
```

**铁约定：**

- **所有事件监听都传 `{ signal }`**，cleanup 里统一 `abort()`——违反它，插件重渲染时会双绑双触发
- `apply` 阶段只 register，**DOM 操作统一发生在 component 被调用时**（内核装配完成后）
- `ctx.ui.register` / `ctx.ui.registerComponent` 自动绑定调用方 fiber：插件卸载自动注销（仅当当前登记 owner 仍为该 fiber；被注销页面若正在渲染则先 cleanup 再清空容器）；显式注销用 `ctx.ui.unregister(key)` / `ctx.ui.unregisterComponent(name)`，`ctx.ui.dispose()` 只卸载当前渲染
- 页面内资源用同目录相对路径（`style.css`、`./front/...`）；共享资源用绝对路径（`/api/...`、`/resource/...`、`/web/...`），**不要写死 localhost 或端口**
- 服务可用 `ctx.api.get/post/del`（自动 JSON 序列化，非 2xx 抛错带 status）；跨插件通信用 `ctx.state` + `state:changed` 事件

### 5.1 图标（`/web/icons.mjs`）

全项目 UI 图标统一来自共享基座 `web/icons.mjs`（Tabler Icons 本地内置子集，MIT，离线可用、运行期零依赖；许可见根 `THIRD-PARTY-NOTICES.md`）。前端插件里 origin 相对路径 import，不要自建图标字典：

```js
import { icon, iconEl } from "/web/icons.mjs";

// 装饰性图标（旁边有文字）——不停用屏幕阅读器
btn.innerHTML = `${icon("plus", { size: 18 })}<span>新增选手</span>`;

// 图标即唯一语义——必须给 label
cell.append(iconEl("trash", { label: "删除该行" }));

// 颜色跟随父元素（stroke="currentColor"，无需在 JS 指定颜色）
statusEl.innerHTML = icon("circle-check", { size: 16 }) + " 已保存";
```

- `icon(name, { size = 20, class, stroke = 1.75, label })` → SVG 字符串；`iconEl(name, opts)` → 真实 `SVGElement`
- `label` 有值渲染 `role="img"` + `aria-label`，无值渲染 `aria-hidden="true"`；未知图标名 `icon()` 返回 `""`、`iconEl()` 返回 `null`（占位安全，不抛错）
- **禁止 emoji 图标、禁止内联复制 SVG path**；缺图标时把准确 path 追加进 `web/icons.mjs` 的 `ICON_PATHS`，再跑 `node web/icons.test.js` 守门
- 模块元数据的 `icon` 字段填**图标名**（`ICON_NAMES` 成员，如 `puzzle`），不是 emoji

## 6. 组件与共享库（什么时候该写组件）

页面代码里反复出现的交互（抽签动画、音乐播放）不要各页重写——按 **L1/L2 分层**沉淀，判据是**有没有生命周期**：

| 层 | 落位 | 准入 | 引入方式 |
|----|------|------|----------|
| L1 共享资产 | `web/lib/*.mjs`、`web/components/compose.mjs`、`web/components/grid.css` | 纯函数/纯样式：无监听、无定时器、无网络、无模块级可变状态；必须配 `*.test.js` | 直接 `import`（origin 相对路径），不注册插件、不进清单 |
| L2 组件类插件 | `modules/component-<名>/`（仅 `front/{plugin,view}.js`） | 有生命周期（监听/定时器/网络/多媒体）且被 **≥2 个页面**复用 | 进 `web/front.json`（`kind:"component"` + `pages`），享受 `enabled:false` 禁用与热开关 |

现有 L1 资产：`/web/lib/random.mjs` 的 `shuffle/pickN/pickOne`（等概率随机，替代有偏洗牌）、`/web/lib/persist.mjs` 的 `createPersistence`（双写持久化）、`/web/lib/undo.mjs` 的 `createUndoStack`（撤销栈）、`/web/lib/timers.mjs` 的 `createTimerRegistry`（定时器登记与统一清理）、`/web/lib/body-class.mjs` 的 `createBodyClassRef`（body class 引用计数）、`/web/lib/reactive.mjs` 的 `loadReactive/createReactiveScope/mountReactiveSafe`（响应式管理页封装）、`/web/components/compose.mjs` 的 `mountFromConfig`（页面装配器）、`/web/components/grid.css`（零媒体查询布局原语 `.grid-cards` / `.grid-flow` / `.grid-split` / `.card`）。现有 L2 组件：`music-player`（音乐播放 + 比赛模式）、`draw-machine`（抽签动画）、`toast`（轻提示）、`confirm-dialog`（确认对话框）、`player-list`（选手名单）、`score-board`（多队计分）、`countdown`（倒计时）、`music-source`（曲库数据源）、`neon-penlights`（霓虹荧光棒人浪），以及主题插件 `theme:neon`（霓虹主题核心）。

组件表 API（`ctx.ui`）：`registerComponent(name, factory)`、`unregisterComponent(name)`、`component(name)`（→ `factory | null`）、`listComponents()`；均为 Cordis Service `ctx.ui` 的方法，注册自动绑定调用方 fiber、卸载自动注销（仅当 owner 匹配）——组件插件被 `enabled:false` 禁用后 `component(name)` 返回 `null`，页面据此降级。完整 API 见[技术参考](./plugin-development.md) §3.2。

**主题插件（`component-theme-<主题id>/`）** 是 L2 的特化形态：注册名用 `theme:<id>` 前缀（主题管理页 `/m/theme-manager/` 按该前缀枚举组件表，自动发现并渲染主题卡），自带激活逻辑（注入样式 + 给 `<html>` 挂主题类 + `localStorage["ystage:theme"]` / `GET /api/theme/active` 对账），组内还可带组件成员（目录 `component-<主题id>-<名>/`，插件管理页「主题插件」标签归为一张组卡）。清单条目加 `label`（中文名）与 `group`（组显示名 / 显式成员）即获得中文名与组卡名。完整契约见[插件开发技术参考](./plugin-development.md) §1.5；主题之间互不 import，禁用 = 主题卡消失、页面回落默认皮肤。

### 6.1 脚手架（组件模式）

```bash
node scripts/new-module.js my-widget "我的组件" --component --pages drag,music-draw
```

组件 id 自动补 `component-` 前缀，只生成 `front/{plugin,view}.js` + `web/front.json` 条目（**不生成** `index.html` / `style.css` / 后端 `plugin.js`）。组件名 = `registerComponent` 的公开标识（kebab-case），页面侧按名字取用。**省略 `--pages` 会写入 `pages: []`，组件不会在任何页面加载**；生成后必须按实际宿主页面补 `pages`（或在命令里显式传 `--pages`）。

### 6.2 页面侧取用（最小范例，含降级）

```js
import { mountFromConfig } from "/web/components/compose.mjs";

// 页面 component 内（el 即 #plugin-root）：
const bridge = { draw: null };            // 组件 props.onReady 回填的实例 API，页面 flow 消费
const mounted = mountFromConfig({
  el, meta, ctx,
  label: "my-feature",                    // 日志前缀
  defaultSlots: { "draw-machine": "[data-slot=draw]" },
  runtimeProps: { "draw-machine": { onReady: (api) => { bridge.draw = api; } } },
});

// 或命令式只取一个组件——组件被 enabled:false 禁用时返回 null，必须降级不崩：
const factory = ctx.ui.component("draw-machine");
if (factory) mounted.cleanups.push(factory(host, props, ctx));
```

`mountFromConfig` 返回 `{ cleanups, mountAll(), cleanup() }`：`cleanup()` 逆序卸载全部已实例化组件（单个抛错不影响其余），与页面 flow 的 cleanup 一起在页面卸载时调用。**组件缺失、插槽缺失、选择器非法一律 warn 后跳过——插槽留空、页面照常工作。**

### 6.3 `front.json` 声明（页面条目 `config`）

```json
{
  "target": "modules/my-feature",
  "enabled": true,
  "config": {
    "compose": ["draw-machine"],
    "slots": { "draw-machine": "[data-slot=draw]" },
    "components": { "draw-machine": { "ticks": 15, "tickMs": 80 } }
  }
}
```

| 键 | 语义 |
|----|------|
| `compose` | 需要装配的组件名，**顺序 = 挂载顺序**；缺省 = `slots` 的键 |
| `slots` | 组件宿主选择器，**键是组件名**；值为字符串 = 单实例 |
| `components` | 组件静态 props（时序/颜色/文案）；运行时 props（页面 `view.js` 提供）浅合并优先 |

> **`compose: []` 不等于零装配**：缺省或显式 `[]` 都按缺省处理，`slots` 非空时会装配全部 slots 并告警；本页零装配请在 `mountFromConfig` 调用时传 `names: []`（见技术参考 §3.8）。

**多实例**：`slots` 的值写成数组（多个宿主选择器），`components` 的值写成数组，**按实例下标一一对应**（数组取第 i 项；`components` 传对象则所有实例共用同一份）。范例：`modules/music-draw/` 三曲库 = 3 个 `music-player` + 3 个 `draw-machine`，宿主用 `data-slot="music-1yearminus"` 之类的短名承载。

组件的完整 API 签名、装配器参数（`runtimeProps` / `names` 条件装配）、`kind` / `pages` 清单字段与组件纪律，见[插件开发技术参考](./plugin-development.md) §3.8 与 §4.1。

## 7. 页面与静态骨架

`index.html` 最小骨架：

```html
<body>
  <div id="plugin-root"></div>
  <script type="module" src="/web/kernel.js"></script>
</body>
```

也可以像 `modules/drag/` 那样把完整静态骨架（控制条、音频元素等）直接写进 HTML，组件只负责绑定既有 DOM 与渲染动态内容——改动更小、样式零回归，复杂页面推荐此法。多页面模块（如 `moving-sth` 的设置页）每页都放内核标签，前端组件内按 DOM 标记分发。

## 8. 持久化双写模板（赛制类模块）

前端保存采用 **localStorage + 服务器双写**，服务器失败静默跳过（比赛现场网络抖动不丢进度）；恢复时先服务器后本地：

```js
const API_URL = "/api/my-feature-process";      // origin 相对路径

function saveState() {
  localStorage.setItem("myFeatureState", JSON.stringify(data));
  fetch(API_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ...data, lastUpdate: new Date().toISOString() }),
  }).catch(() => {});
}
// 恢复链：loadStateFromServer() 失败 → loadLocalState() → 都没有则 initNewGame()
```

同类重复代码已沉淀成 L1 共享库：`createPersistence`（双写/恢复链/重置）、`createUndoStack`（撤销栈）、`shuffle/pickN/pickOne`（随机抽取）——新页面优先 import 它们，别再手写一遍（签名见[插件开发技术参考](./plugin-development.md) §3.8）。

## 9. 生命周期：挂载、停用、热重载

- **挂载**：后端装配器按 `server/plugins.json` 顺序挂载（`inject` 未满足先 `PENDING`，后方 provider 提供后自动唤醒；全部挂载后 `ctx.db.initialize()` 建库/物化/迁移并触发 `onReady`）；前端按 `web/front.json` 装配，`register` 后按 key 渲染。`ctx.ui.register` 绑定调用方 fiber，页面被自动注销时若正在渲染会先 cleanup 再清空容器
- **停用**：物理生效——后端路由与页面 404、前端代码不再下载；**SQLite 数据保留**（定义注销但数据行不动），重新启用即恢复
- **热重载**：改盘上的后端插件文件 → 管理页点"重载"→ 请求排空（默认 15s 上限，超时强制继续；重挂间隙命中旧路径返回 503）→ 逐出**整个插件目录**的 require 缓存 → 新代码生效，**全程无需重启**；前端 JS/HTML/CSS 改动需刷新页面
- **改 config**：管理页写回清单后走 Cordis 原生 `fiber.update(config)`（`Config` 校验/归一化 + 同 fiber 重启 re-apply），不再卸载/逐出缓存重挂；机制是否产生业务效果取决于插件是否声明并读取 config——当前内置后端插件均未声明 `Config`/未读取第二参，后端清单也无 `config` 项，实际静态配置在 `web/front.json` 的页面条目
- **前端插件开关**：落盘后刷新页面生效（组件类插件同理——`enabled:false` 时不被任何页面加载）；`assemblePage` 返回 `{ ctx, errors, dispose }`，`dispose()` 先 `ui.dispose()` 再逆序释放已挂 fiber

## 10. 命名约定

| 类别 | 规则 | 示例 |
|------|------|------|
| 模块目录 | 小写+连字符 | `modules/music-draw/` |
| 组件类插件目录 | `component-<组件名>` | `modules/component-music-player/` |
| 主题插件目录 | 核心 `component-theme-<主题id>`；成员 `component-<主题id>-<名>` | `modules/component-theme-neon/`、`modules/component-neon-penlights/` |
| 后端/前端插件文件 | 固定名 | `plugin.js` / `front/plugin.js` |
| API 端点 | `/api/{功能前缀}-{资源}` | `/api/drag-process` |
| 数据库名 | 与 API 前缀对应 | `drag-process` |
| localStorage key | 功能+描述 | `dragBattleState2_player1` |
| CSS class / HTML id | 小写+连字符 | `.node-box`、`draw-music-btn` |
| JS 变量/函数 | camelCase | `drawMusic` |
| 组件名 | 小写+连字符（`registerComponent` 的公开标识） | `music-player`、`draw-machine` |
| 图标名 | 小写+连字符，须 ∈ `ICON_NAMES` | `home`、`device-gamepad-2` |

## 11. 验证清单（每步都要实际跑）

- [ ] 重启 `node server.js`，控制台 `[cordis] 装配完成` 且无 error
- [ ] 访问 `/m/my-feature/` 正常渲染；`/m/plugin-manager/` 中本插件"已挂载"无 error
- [ ] 管理页**停用再启用**：路由/页面 404 后恢复，数据不丢
- [ ] 刷新页面、二次进入，无重复渲染、无控制台红错
- [ ] 用到了组件时：管理页前端 tab 禁用该组件插件 → 刷新页面，插槽留空但页面照常工作（降级不崩）
- [ ] `node server/run-unit-tests.js` 全绿（24 个测试文件，含插件自包含边界 `plugin-isolation.test.js`）
- [ ] `node scripts/endpoint-diff.js --compare` 全绿（35/35，不破坏既有 HTTP 行为基线，不重录）

## 12. 实例索引（按需照抄）

| 实例 | 学什么 |
|------|--------|
| `modules/select/` | 最小后端插件：纯页面元数据注册 |
| `modules/drag/` | 完整范式：数据库 + 路由 + 复杂前端 + 静态骨架绑定 + cleanup |
| `modules/setting/` | 多文件前端聚合（set-*.js → front/view.js） |
| `modules/moving-sth/` | 多页面模块（游戏页 + 设置页，DOM 标记分发） |
| `modules/plugin-manager/` | 管理面：assembly 服务、config 机制、页面本身即可替换插件 |
| `modules/component-music-player/` | L2 组件范例：音乐播放 + 比赛模式归一（`body` class 引用计数、宿主 audio 只 pause 不删） |
| `modules/component-draw-machine/` | L2 组件范例：抽签/闪现动画归一（定时器登记、回调式结果交付、等概率 `pickOne`） |
| `modules/component-theme-neon/` | 主题插件范例：`theme:` 组件注册、样式/氛围层注入、localStorage + 服务端激活对账、battle-mode 守卫 |
| `modules/theme-manager/` | 主题管理页：枚举组件表自动发现主题卡、系统级主题 API（PUT id 校验 + SQLite 落盘） |
| `modules/music-draw/` | 多实例接入范例：三曲库 = 3 个 `music-player` + 3 个 `draw-machine`（数组槽位按下标一一对应） |
| `modules/game-composer/`、`modules/custom-stage/` | 可视化编排与组合舞台：布局驱动 `mountFromConfig`、组件连线（数据/事件）与运行期降级 |
| `modules/music-library/`、`modules/core-*` | 纯后端功能插件与共享路由插件：自包含 `plugin.js` + `ctx.db` / `ctx.paths` / `ctx.server` / `ctx.manifest`，不 require 项目内 `server/` |
| `web/components/compose.mjs` | L1 装配器实现：`mountFromConfig` 的降级 / props 合并 / 多实例下标语义（配 `compose.test.js`） |

## 13. 常见坑

1. **两份装配清单不同步**——用脚手架，别手改；页面元数据只在 `plugin.js` 的 `registerPage` 声明（没有 `modules.json` 可改）
2. **inject 写法或服务名错**——`inject` 只能是数组或对象（不支持字符串）；未提供的服务让 fiber 停在 `PENDING`，启动收尾记 error 跳过、管理面热挂直接拒绝；去管理页看 error
3. **`scope.use(fn)` 无路径中间件** → 热重载排空失效，禁止
4. **监听不传 `{ signal }`** → 重渲染双绑，事件触发两次
5. **写死 `localhost:3000`** → 换环境即坏，一律 origin 相对路径
6. **改了内核/共享设施** → 新增功能默认自包含于 `modules/<id>/`，不改内核与共享设施；缺图标按 §5.1 向 `web/icons.mjs` 追加 path，L1 共享资产（`web/lib/*.mjs`、`web/components/compose.mjs`、`web/components/grid.css`）仅做维护性修改，并须同步其同名测试、复跑 `node server/run-unit-tests.js` 与 `node scripts/endpoint-diff.js --compare`
7. **后端插件 require 项目内 `server/` 或 npm 包** → 便携 bundle 下外置插件解析失败；只用 Node 内置、同目录相对模块与 `ctx` 注入服务（上传中间件用 `ctx.server.multer`）——`plugin-isolation.test.js` 会拦
8. **用 emoji 或自绘/粘贴 SVG 当图标** → 多份事实来源必然漂移；统一走 `web/icons.mjs` 的 `icon()` / `iconEl()`
9. **组件内模块级可变状态** → 页面同时挂载同一组件多个实例时串台（音乐播放器 P0 缺陷根因）；状态只放工厂调用的局部变量
10. **给 `document.body` 加 class 未成对移除** → 组件可能被中途卸载，残留 class 污染后续页面；同页多实例共享 body 类时用引用计数，最后一个退出者才移除
11. **多实例共享宿主 `<audio>` 不校正 `src`** → "点 A 的按钮播 B 的歌"；启动前按当前结果校正，且宿主 audio 只 pause/归零、绝不删除
12. **`[data-slot]` 宿主放在 `opacity:0` 祖先里** → 比赛模式播放器不可见；插槽宿主必须在 opacity 作用域之外
13. **组件 import 其他组件** → 单个组件禁用会级联崩溃；组件之间保持零依赖
14. **从 DOM 读取业务文本用了 `innerText`** → 祖先刚从 `display:none` 切回（如退出 `body.battle-mode` 的同一帧）时可能拿到空串；读取选手名/技能名等纯文本业务数据一律用 `textContent`（`battle-group1` / `battle-group1-2` 曾因此误报「选手名称无效」）

---

出包与分发见[打包与发布](./packaging.md)；更多文档见[文档索引](./README.md)。
