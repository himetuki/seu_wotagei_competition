# 快速上手

> 《Y.StageX 手册》章节 · 读者：现场使用者与开发者（对应 v6.4.1）
> 插件开发请进阶阅读 [插件开发教程](./tutorial.md) 与 [插件开发技术参考](./plugin-development.md)。

## 1. 项目是什么

**Y.StageX** 是 WOTA 艺（荧光棒舞蹈）对战平台：管理选手、技能、音乐，支持一年加组、一年内组、团体赛、Drag 对阵树等赛制。（Y.Stage 每年一届，X 代表跨届通用；旧称 Y.Stage3 来自软件在 Y.Stage3 赛前开发并在赛时使用。）

架构一句话：**万物皆插件**。每个功能模块 = 一对插件（后端 `plugin.js` + 前端 `front/plugin.js`）+ 两份装配清单条目（`server/plugins.json` 与 `web/front.json`；页面元数据由后端插件 `ctx.modules.registerPage` 声明）；页面仍是独立页面 `/m/<id>/`，由服务端（Node 内置 http + 自研 y-router + cordis 插件内核，内核能力以 Cordis `Service` 提供）与前端内核（`/web/kernel.js`）分别装配。**新增功能不需要修改任何共享代码。** 外观同样插件化：主题以「主题插件组」形式启停，在 `/m/theme-manager/` 一键切换系统级主题（默认 / 霓虹等，全场屏幕刷新生效）；运行时可在 `/m/plugin-manager/` 启停插件、编辑 config、热重载，并用「主题插件」标签整组管理主题。当前架构与迁移说明见 [Cordis 服务化架构](./cordis-architecture.md)；本手册聚合页为 `docs/handbook.html`（在线版：<https://himetuki.github.io/seu_wotagei_competition/>）。

## 2. 现场使用者（便携包）

1. 从 Release 下载 `YStageX-Portable.zip`（历史 Release 中旧名 `YStage3-Portable.zip` 为同一便携包的更名前资产），解压到一个**专用文件夹**
2. 双击 `启动YStage.bat`，浏览器访问 <http://localhost:3000>
3. 首次运行会自动生成缺失的 `resource/` 目录结构
4. 用完关闭窗口即可

> 端口 3000 被占用时自动改用 3001、3002……，并在窗口打印实际地址，访问打印出的地址即可。

**停止与自检**：

- 正常退出：`Ctrl+C`，或在终端输入 `q` / `exit`
- 数据自检：输入 `t` / `test`，确认本机能否正常读写数据库（**重要比赛前建议在备用电脑也跑一遍**）

### ⚠ 赛前准备清单（下载 ≠ 能直接上场）

解压后得到的是"空舞台"：程序能启动，但**没有选手、音乐和技能数据**，操作流程也需要提前熟悉。请至少提前 1~2 天完成：

1. **上手演练**：用测试数据完整跑一遍"导入 → 分组编排 → 抽音乐 → 比赛 → 出分"，第二次再重置走一遍——现场节奏快，当天才第一次点开页面是最大风险
2. **音乐文件**：按组别放入 `resource/musics/` 下对应目录（`1yearplus` / `1yearplus_ex` / `1yearminus` / `games_musics` / `musics_free`），mp3/wav，刷新页面自动扫描；或直接在"音乐导入"页上传
3. **参赛人员列表**：txt 一行一个名字（UTF-8），设置中心批量导入；一年加组与一年内组是两份独立名单
4. **技能/奖项**：设置中心维护（抽取与颁奖要用）
5. **赛前检查**：`t` 自检 + 试播一首音乐 + 备份 `resource/` + 备用机演练

详见[日常使用](./usage.md)。

## 3. 开发者环境（源码运行）

```bash
npm install          # 安装依赖
npm run build        # 依次构建 vendor:petite-vue、cordis 内核、前端内核、服务端 bundle（产物均 gitignored）
node server.js       # 启动，控制台出现 [cordis] 装配完成 即成功
```

- 克隆或换新环境后**必须先 `npm run build`**——内核产物不入库，缺它启动会快速失败并给出修复指引
- 数据自检：启动后终端输入 `t`；开发测试入口 `node server.js --test`（跑完自动退出，exit 0）
- 装配自检：`node server.js --test-cordis`（插件装配断言 v2：A1–A6.9，含数据库基线、元数据唯一来源、inject PENDING 语义、管理链路与排空）
- 单元测试：`node server/run-unit-tests.js`（24 个测试文件：server 13 + web 11）
- HTTP 行为基线：`node scripts/endpoint-diff.js --compare`（35/35，不重录直绿）
- 便携打包：`node scripts/make-portable.js [--zip]`（bundle 形态产出 `YStageX-Portable/` 与同名 zip；CI 在推送 `v*` 标签时自动出包并发布 Release）

## 4. 数据在哪

全部运行数据都在 `resource/` 文件夹（SQLite 数据库、音乐库、json 快照、图片）。**备份 = 复制整个 `resource/` 文件夹**，详见[日常使用](./usage.md)。
