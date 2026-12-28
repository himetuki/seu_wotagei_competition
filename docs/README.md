# Y.StageX 文档索引

《手册》聚合页：**[handbook.html](./handbook.html)**（深色静态页，双击即看，含导读、使用与开发各章及 Cordis 架构章节）。

## 分章文档

| 文档 | 内容 | 读者 |
|------|------|------|
| [getting-started.md](./getting-started.md) | 项目简介、便携包运行、开发者环境 | 所有人 |
| [usage.md](./usage.md) | 页面地图、数据导入、比赛流程、主题/插件管理、可视化编排与组合舞台、小游戏、备份恢复 | 现场使用者 / 管理员 |
| [plugin-manager.md](./plugin-manager.md) | 插件管理页：启停 / 热重载 / config | 管理员 |
| [tutorial.md](./tutorial.md) | 插件开发教程（上手导览，13 节，含组件与共享库） | 开发者 |
| [plugin-development.md](./plugin-development.md) | 插件开发技术参考（API / 参数 / 结构 / 生命周期） | 开发者 |
| [cordis-architecture.md](./cordis-architecture.md) | Cordis 服务化/解耦架构：服务清单、装配与卸载时序、路由 scope/tail 层、清单与元数据单一来源、插件自包含边界、前端生命周期、测试关口 | 开发者 / 维护者 |
| [packaging.md](./packaging.md) | 打包、便携布局、插件热替换、自动发布 | 出包同学 |
| [cordis-decouple-plan.md](./cordis-decouple-plan.md) | 已实施（历史设计记录）：Cordis 服务化解耦改造计划与不变式 | 维护者（历史参考） |
| [../AGENTS.md](../AGENTS.md) | 开发者权威指南（与实现逐字核对） | 开发者 |
| [../README.md](../README.md) | 项目总览与用户手册 | 所有人 |

## 维护约定

- 各 `.md` 为**唯一事实源**；`handbook.html` 是自包含静态聚合页（内嵌各章内容，可离线双击打开）——修改 md 后请同步 handbook 对应章节
- 开发者契约以 `AGENTS.md` 为最高权威；docs 与其冲突时以 AGENTS.md 为准
- 架构现状见 [cordis-architecture.md](./cordis-architecture.md)；`cordis-decouple-plan.md` 仅作历史设计记录保留，不代表当前实现细节
