# 安全说明与威胁模型

本文件说明 Y.StageX（WOTA 艺比赛系统）的安全边界与已声明的受信面，供安全扫描工具与
审计者参考。结构化策略见 `.mimosa/security-policy.json`。

## 部署形态

面向**单机 / 局域网现场比赛**：由本机运维者启动 `node server.js`（或便携包 `启动YStage.bat`），
现场浏览器经局域网访问。不面向公网部署（见 README「可以部署到公网远程使用吗」）。

> **当前无登录/鉴权**：服务监听本机所有接口，全局 CORS 允许任意来源（`Access-Control-Allow-Origin: *`）；能访问该端口的局域网客户端都可调用数据写入、上传、主题切换与 `/api/plugins*` 管理接口，并改写清单条目中已存在插件的 `enabled`、`config`（不能经 HTTP 提交插件代码或修改 `target`/路径）。`/m/plugin-manager/` 的自保护只阻止操作自身，不是访问控制。请在受信、隔离的局域网使用，不要把「不建议公网部署」当作技术访问控制。

## 资产

- `resource/` 数据层：SQLite 业务数据（`resource/sqlite/y-stage.sqlite`）、音乐库、JSON 数据文件
- `modules/` 插件层：各功能模块的插件代码（便携形态下位于可写的 `plugins/` 目录）

## 不可信输入

- HTTP 请求体 / 查询串 / 路径参数（来源：局域网浏览器客户端；含 `/api/plugins*` 管理接口写入的 `enabled`、`config` 等字段）
- multipart 上传的文件内容与原始文件名

**本地受信但运行期会被管理接口写入的输入**：仓库文件、装配清单（`plugins.json` / `front.json`）与插件代码的初始内容由本机运维者控制，属受信；管理接口写入的 `enabled` / `config` 来自 HTTP 请求体，按不可信输入处理（不改变 `target`/路径）。理由见下节信任边界。

## 信任边界

| 边界 | 判定 | 依据 |
|------|------|------|
| 局域网 HTTP 客户端 → 服务端路由 / 静态服务 / 数据写入与管理 API | **不可信** | 路径相关入参经 `safeJoin` / `safeBasename` 或静态层等价的 `path.relative` 校验约束在基准目录内；管理 API 只能改已有清单条目的受控字段，无鉴权与来源限制（见部署形态） |
| 本机运维者 → 仓库文件、`plugins/` 清单、插件代码 | **可信** | 运维者已拥有本机文件写权限；改插件代码/清单即等价于在本机执行代码的权限 |
| 管理接口写入的 `enabled` / `config` | **不可信输入** | 来自 HTTP 客户端；只写回已有条目，不改变 `target`/路径；`config` 仅在插件声明 `Config` 时由 Cordis 校验，当前内置后端插件未声明 `Config`/未读取 config |

### 为什么"插件加载"是受信操作

本项目的核心设计是**万物皆插件**：插件以运行期从磁盘加载（`require(模块目录/<id>/plugin.js)`），
配合 `require.cache` 逐出实现热重载。这是插件架构的**必需机制**，其含义是
「能在本机放置插件文件的人，本就能在本机执行代码」——不构成额外提权。

HTTP 层无法提交插件代码或改变插件路径/`target`；但局域网客户端可通过无鉴权的管理接口改写已有条目 `enabled` / `config`（不改变代码文件或加载路径）。装配清单的模块 id 经 slug 白名单校验（`^[a-z0-9][a-z0-9-]*$`）。

主题插件系统未新增代码提交面：清单字段 `label` / `group.name` 为展示元数据（随
`GET /api/plugins` 快照透传给管理页渲染）；`group.members` 会影响管理页「启用/禁用整组」实际操作的成员集合，属于受信清单的行为配置；`PUT /api/theme/active` 仅接受经
`/^[a-z][a-z0-9-]{0,39}$/` 校验的主题 id，写入 SQLite 文档存储。

## 安全不变量

1. HTTP 来源的路径片段必须经 `safeJoin`（resolve 后断言位于基准目录内）与 `safeBasename`
   （只接受纯文件名）或静态层等价的 `path.relative` 校验，不得逃逸出其指定目录
2. 参与路径拼接的模块 id 必须是安全 slug，在装配清单解析的信任边界处集中校验
3. 静态服务仅暴露白名单路径（`/resource/**`（明确排除 `/resource/sqlite/**`）、`/web/**`、`/favicon.ico`）；
   仓库源码（`/server/**`、`/scripts/**`、`/package.json`）不可经静态层读取
4. 管理接口只允许操作清单中已存在的插件条目；`plugin-manager` 对自身的启停/重载/config 一律返回 400；不提供经 HTTP 提交插件代码或改变插件路径的入口

上述路径/静态相关不变量由 `server/utils.test.js`、`server/http/static.test.js`、`server/core-plugins.test.js` 等用例覆盖；插件自包含由 `server/cordis/plugin-isolation.test.js` 守门。

## 已声明的排除项（扫描器误报说明）

以下模式在静态扫描中可能被判为高危，但经逐项核实属误报或架构必需：

1. **`loader.js` 的 `require(插件路径)`** —— 插件架构核心机制（见上），加载对象为受信本机文件
2. **`scripts/` 下开发者工具** —— 本机手动执行，入参来自命令行且已做 slug 校验，非对外攻击面
3. **`*.test.js` 中对 127.0.0.1 的请求** —— 验证自研 HTTP 层真实行为，非 SSRF 面
4. **注释与文档中的示例路径字符串** —— 非可执行代码

## 已修复的真实问题（v6.0.5）

安全扫描确实发现并已修复以下真实缺陷：

- `/api/move_to_recycle` 的 `filename` 未校验即拼入路径 → 可读写/删除任意文件（**已修**：只接受纯文件名）
- `/resource/json/:jsonfile` 的 `path.basename` 兜不住特殊值（**已修**）
- `resolveMusicDir` 缺少越界断言（**已修**：断言不越出 `RESOURCE_DIR`）

## 报告问题

本项目为社团内部工具。如发现安全问题，请先备份 `resource/` 目录后联系维护者
（见 README「联系方式」），请勿在公开渠道披露。
