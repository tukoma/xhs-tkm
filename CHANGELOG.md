# Changelog

## 4.1.0 — 2026-12-30

首个公开版本，统一以 `xhs-tkm`（TKM）品牌发布。

- 品牌与标识：技能、CLI、npm bin 与 MCP 服务名统一为 `xhs-tkm` / `xhs-tkm-dev` / `xhs-tkm-mcp`；环境变量前缀 `XHS_TKM_*`；任务空间 `xhs-tkm-agent`；本地数据目录 `~/.xhs-tkm`；schema 标识 `https://xhs-tkm.local/...`；DOM 临时标记 `data-xhs-tkm-*`；媒体下载 UA `xhs-tkm-media/1.0`；发布产物 `dist/xhs-tkm/` 与 `dist/xhs-tkm-v4.1.0.zip`。旧标识不提供兼容别名，旧数据目录与旧配置不会自动迁移。
- 无需浏览器的离线能力：`--help`、`--version`、`doctor` 离线检查、`quota` 配额状态、`audit` 本地审计检索、发布 JSON 离线校验（`--dry-run --all-errors`）、`archive-list` / `archive-get` 离线归档，以及 `mcp` 本地 MCP 服务（stdio 与 Streamable HTTP）。
- 浏览与互动：`feed`、`search`、`read-note`（含页面内嵌 state 增强与 `stateContract` 校验）、评论/回复、私信、通知与点赞操作，全程带风控熔断、安静时段、写后校验与人工交接（`hand-off`）。
- 创作者中心：`creator-publish` / `creator-edit` / `creator-visibility` / `creator-delete` 覆盖发布、草稿、编辑、可见范围与删除；`creator-analytics` / `creator-note-stats` 通过被动 CDP 读取页面已发起的数据看板响应；公开可见变更需显式确认（`--confirmed-public`），删除需 `--confirm`。
- 多账号与本地隔离：全局 `--account <slug>`（或 `XHS_TKM_ACCOUNT`）把配置、状态、审计、归档与运行锁隔离到 `~/.xhs-tkm/accounts/<slug>/`；slug 严格校验并拒绝符号链接/目录联接。
- 安全与护栏：敏感内容与机器人话术扫描、URL 与媒体下载的 SSRF 防护、MCP Bearer 令牌常量时间比较与非回环地址强制鉴权、无 CORS 通配头、凭证与发布声明的离线校验。
- 测试与质量门：零第三方依赖；`npm run lint`、`npm test`、`npm run build`、`npm run release` 全绿。
- 公开仓库清场：移除内部版本记录测试与本地评测/结果记录，公开树只保留技能源码、安装器、通用测试与构建/校验工具；发布包由 `npm run build` 生成，经 GitHub Release 附件分发（`dist/` 不入库）。
