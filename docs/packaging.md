# 打包与发布

> 《Y.StageX 手册》章节 · 面向负责出包与分发的同学。

## 1. 一键打包

```bat
build.bat
```

等价于：构建全部产物（`npm run build` = `vendor:petite-vue` → `build:kernel` → `build:web` → `build:server`）→ `node scripts/make-portable.js --zip` → 产出 `YStageX-Portable/` 目录与同名 zip。解压即用，无需安装 Node。

`make-portable.js` 支持 `--out <目录>`（自定义输出位置）、`--zip`（打压缩包）、`--no-resource`（不带数据目录）。

## 2. 便携包布局（三层分离）

```
YStageX-Portable/
├── node/       # Node 运行时（复制构建机的 node.exe，可与应用分别升级）
├── app/        # 应用核心（bundle 形态：server.bundle.cjs + sql-wasm.wasm + web/ 整树；整体替换即升级）
├── plugins/    # ★ 插件组件层：两份清单 + 全部模块代码（可写、可热替换）
├── resource/   # 数据层：sqlite/、musics/、json/、images/
├── 启动YStage.bat
└── 说明.txt
```

- `plugins/` 与 `resource/` 在升级应用时**原地保留**——选手数据、比赛进度、自定义配置不丢失
- 启动脚本通过 `Y_STAGE_PLUGINS_DIR` / `Y_STAGE_RESOURCE_DIR` 环境变量把插件层与数据层指向外置目录，**清单与 config 的改动即时落盘、重启保持**
- `app/web/` 是**整树复制**（含 `dist/` 内核产物与 `icons.mjs` 等共享前端资产，排除 `*.test.js` 与 `front.json`），而不是只带 `dist/`——保证便携包内 `/web/icons.mjs` 等共享资产可达
- `app/server.bundle.cjs` 只含 Cordis 内核与内核服务（`server` / `db` / `modules` / `paths` / `manifest` / `assembly`），**不内联外置插件**；`plugins/modules/` 下的模块（含 `core-*` 共享路由插件、`music-library`）在运行时经真实 `require` 加载并参与 `require.cache`（热重载语义与源码形态一致）
- **外置插件自包含硬约束**：`modules/<id>/` 后端代码（`plugin.js` 及兄弟模块）只能 `require` Node 内置模块、同目录相对模块，或使用 `ctx` 注入服务（`ctx.paths` / `ctx.db` / `ctx.server` / `ctx.manifest` 等）；不得 `require` 项目内 `server/`、跨目录相对路径或 npm 包（上传中间件取 `ctx.server.multer` / `ctx.server.multerVersion`）。`server/cordis/plugin-isolation.test.js` 静态扫描守门；出包前请跑 `node server/run-unit-tests.js`（24 个测试文件）确认全绿

## 3. 插件热替换（无需重新出包）

1. 直接修改 `plugins/` 下的文件（改 `modules/<id>/plugin.js` 逻辑、增删模块目录）
2. 打开 `/m/plugin-manager/` 对该插件**热重载**——排空在飞请求 → 逐出该插件目录 require 缓存 → 重挂，改盘即生效（热重载/改 config 间隙命中该插件路由的请求返回 503，且 404 兜底永远在 tail 层、不会抢答重挂路由）
3. 新增模块：在 `plugins/plugins.json` 追加条目后重启；前端插件在 `plugins/front.json` 加条目（页面元数据写在该模块 `plugin.js` 的 `registerPage`；可用 `node scripts/new-module.js` 生成骨架并自动追加两份清单）

## 4. GitHub Actions 自动发布

`.github/workflows/package.yml`：推送 `v*` 标签或手动触发即可自动构建，产出 `YStageX-Portable.zip` 工件并随 Release 发布。

发布资产：`YStageX-Portable.zip`（运行版便携包）、`y-stageX-dist.zip`（同运行版副本）、`y-stageX-source.zip`（源码归档）、`y-stageX.exe`（7z 自解压安装器）；tag 推送时自动创建/更新 GitHub Release，手动触发仅上传 Actions 工件。历史 Release 中的 `YStage3-Portable.zip` 是更名前的旧文件名。

> 跨平台提示：便携包内的 node.exe 取自构建机，Windows 包需在 Windows 上构建；如需 macOS/Linux 分发，在对应系统上执行 `node scripts/make-portable.js` 即可。
