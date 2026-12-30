# xhs-tkm

> 给 AI Agent 用的「小某书」拟人化操作技能：零依赖 Node.js CLI + 本地 MCP。

xhs-tkm（TKM，v4.1.0）是一个装进 AI 工具（Claude Code、Cursor、Codex 等）的技能包。装好之后，直接用日常说话的方式告诉 Agent 想在小某书里做什么——浏览、搜索读帖、评论回复、私信、发笔记/草稿、看数据、离线归档——它会按内置流程和护栏一步步完成。

所有操作都在你自己已登录的浏览器里进行；遇到扫码、验证码或风控，会把浏览器交还给你本人处理。

> 独立第三方工具，与任何平台官方无关；使用时请遵守平台规则和当地法律法规。

## 能做什么

- **浏览与读帖**：推荐流、关键词搜索、笔记详情、用户主页、我的收藏/点赞/笔记、评论与回复。
- **互动与私信**：评论、回复评论、点赞/收藏/关注、通知回复；私信列表、阅读、发送与陌生人消息。
- **创作者中心**：图文/视频发布、草稿、编辑、可见范围、删除、数据看板与单篇数据。
- **离线能力**：本地归档检索（防删帖备份）、审计日志检索、发布 JSON 离线校验、配额查看。
- **本地 MCP 服务**：把同一套能力暴露成 MCP 工具（stdio / Streamable HTTP），默认只读，显式开放写操作。
- **多账号隔离**：`--account <名字>` 把配置、状态、审计、归档分开存。
- **安全护栏**：风控熔断、安静时段、写后校验、公开可见与删除的二次确认、敏感内容扫描、下载地址校验。

## 环境要求

- Node.js >= 20（零第三方依赖，不需要 `npm install`）
- 实时浏览、互动、发布需要本机已安装并正在运行 `ego-browser`，且已加入 PATH；首次登录/验证码由你本人在 ego-browser 里完成
- 离线命令（`--help`、离线校验、归档读取、配额与审计、MCP 服务等）不需要浏览器

## 安装

两种方式任选：

**方式 A · 下载安装包**：在 [Releases](https://github.com/tukoma/xhs-tkm/releases/tag/v4.1.0) 下载 `xhs-tkm-v4.1.0.zip`，解压后进入解压目录运行：

```bash
node install.mjs
```

**方式 B · 直接用本仓库**（无需先构建）：

```bash
git clone https://github.com/tukoma/xhs-tkm.git
cd xhs-tkm
node install.mjs
```

安装器会自动检测本机已有的 AI 工具技能目录（Claude Code、Cursor、Codex、Antigravity、OpenCode、通用 `~/.agents`）并复制技能；从仓库运行时直接使用 `src/` 里的源码。

常用选项：

```bash
node install.mjs --all                          # 写入全部受支持的技能目录
node install.mjs --target <技能目录或父目录>      # 指定写入位置（<dir>/xhs-tkm）
node install.mjs --dry-run                      # 仅预览，不写入
node install.mjs --uninstall                    # 卸载（不需要源文件，只需保留本安装脚本）
```

没有检测到已安装的 AI 工具时，默认写入 `~/.agents/skills/xhs-tkm`。

打开你的 AI 工具，用日常语言说明本次想在小某书里做什么；Agent 会先读已安装的 `SKILL.md`。如果客户端不热加载新技能，新开/重启会话，或先让 Agent 读一下安装目录里的 `SKILL.md`。也可以把压缩包（或解压后的目录）直接交给一个新的 Agent：让它运行 `node install.mjs`，再告诉它你的需求。

## 快速上手

在已安装的技能目录（例如 `~/.claude/skills/xhs-tkm`）里执行：

```bash
node scripts/xhs.mjs --version              # xhs-tkm v4.1.0
node scripts/xhs.mjs --help                 # 全部命令与参数
node scripts/xhs.mjs doctor                 # 体检：Node / ego-browser / 登录态 / 配额
node scripts/xhs.mjs quota                  # 离线查看配额与风控状态
node scripts/xhs.mjs audit --limit 20       # 离线查看最近 20 条本地审计记录
```

常用流程：

```bash
# 看看推荐流 / 搜个关键词 / 读一篇笔记
node scripts/xhs.mjs feed --limit 15
node scripts/xhs.mjs search --keyword "关键词" --limit 10
node scripts/xhs.mjs read-note --url '<笔记URL>'

# 发布前先离线校验 JSON，再 dry-run 检查
node scripts/validate-artifact.mjs publish.json
node scripts/xhs.mjs creator-publish --json-file publish.json --dry-run --all-errors

# 状态与登录交接
node scripts/xhs.mjs status
node scripts/xhs.mjs hand-off
```

完整命令、参数与行为以 `node scripts/xhs.mjs --help` 为准；返回结果是 JSON，失败时看 `code` / `reason`。

## 本地 MCP 服务

`mcp` 命令把同一套 CLI 命令暴露为 MCP 工具（零第三方依赖）：默认只暴露只读工具；显式传入 `--allow-writes` 才注册写工具，写操作仍走完整风控、公开确认与删除确认。

### stdio 模式（Claude Code / Cursor / VS Code）

```bash
claude mcp add xhs-tkm -- node <技能目录>/scripts/xhs.mjs mcp --transport stdio
```

```json
{
  "mcpServers": {
    "xhs-tkm": {
      "command": "node",
      "args": ["<技能目录>/scripts/xhs.mjs", "mcp", "--transport", "stdio"]
    }
  }
}
```

VS Code（`.vscode/mcp.json`）把 `mcpServers` 换成 `servers`。需要写操作时在 `args` 末尾加 `"--allow-writes"`。

### 安全 HTTP 模式（Streamable HTTP `/mcp`）

```bash
# 仅本机回环地址（默认 127.0.0.1:18060），无需令牌
node scripts/xhs.mjs mcp --transport http --host 127.0.0.1 --port 18060

# 监听非回环地址必须提供令牌，否则拒绝启动
node scripts/xhs.mjs mcp --transport http --host 0.0.0.0 --port 18060 --token "<随机长令牌>"
```

- 只暴露 `GET /health` 与 `POST /mcp`（JSON-RPC 2.0），请求体上限 1 MiB
- 没有 CORS 通配头；带 `Origin` 的请求只允许本机来源
- 配置令牌后 `/mcp` 必须带 `Authorization: Bearer <token>`
- 令牌也可通过环境变量 `XHS_TKM_MCP_TOKEN` 提供

## 多账号隔离

用全局参数 `--account <简称>`（或环境变量 `XHS_TKM_ACCOUNT`）把配置、状态、审计、归档与运行锁隔离到 `~/.xhs-tkm/accounts/<简称>/`；不传时使用 `~/.xhs-tkm`。

```bash
node scripts/xhs.mjs feed --account main --channel 美食
node scripts/xhs.mjs mcp --transport stdio --account main
```

## 安全约定

- 发布默认 `private`（仅自己可见）；公开可见的变更必须得到明确确认（`--confirmed-public`）
- 删除草稿必须精确定位；写操作先 `--dry-run`，失败或未生效会返回错误码，不记成功配额
- 修改配置、重置熔断需要 `--confirm`；安静时段（01:00–06:30）阻塞写操作
- 创作者数据只读取页面自己发起的响应，不伪造签名、不重放接口；下载校验目标地址与大小/类型
- 不编造内容；AI 生成内容按页面要求声明
- 所有本地数据都在 `~/.xhs-tkm`，删除该目录即可清空

## 包内文件

- `src/` — 技能本体与源码：`SKILL.md`、`scripts/xhs.mjs`、`scripts/lib/`、`validate-artifact.mjs`、`schemas/`；`node install.mjs` 可直接从这里安装
- `install.mjs` — 跨 Agent 安装器
- `VERSION` — 版本号
- `CHANGELOG.md` — 版本变更记录
- `package.json` — 脚本入口（构建 / 测试 / 发布打包）
- `tests/`、`tools/` — 通用测试与检查/构建脚本（改代码时用，普通使用不需要）
- 发布包 `xhs-tkm-v4.1.0.zip` — 在 [Releases](https://github.com/tukoma/xhs-tkm/releases/tag/v4.1.0) 附件下载（`dist/` 为 `npm run build` 生成，不入库）

## 许可

MIT License，见 [LICENSE](LICENSE)。

> 本项目为独立第三方工具，与任何平台官方无关；使用时请遵守平台规则与当地法律法规。
