---
name: xhs-tkm
description: TKM xhs-tkm：小红书（Xiaohongshu）拟人化浏览、搜索读帖、评论/私信、发布/草稿/编辑/可见范围/删除/数据看板与离线归档；含护栏。
metadata:
  version: "4.1.0"
---

# xhs-tkm

入口（技能内）：`node scripts/xhs.mjs --help`、`node scripts/validate-artifact.mjs <publish.json>`。命令、参数与防护流程以 `--help` 为准；失败先读 JSON 的 `code`/`reason` 并按 `reason` 处理。

## 首次与运行
- 场景/目标/内容由用户当次说明决定，不预设历史。首次静默跑 `node scripts/xhs.mjs doctor`；需扫码/验证交人工。
- 对用户说日常中文，不暴露命令/参数/错误码/脚本名；默认值自处理，只问缺失偏好与授权。
- 公开可见（发布/编辑/权限）先给用户看标题/正文/配图/声明并确认后再执行；删除、配置变更等授权须来自用户当次明确确认，不替用户拍板。
- 真人语气：字数镜像，一轮 1–2 点，不用编号问卷/客服套话/群发模板。

## 红线
- 绝不用 `--allow-sensitive` 发送微信号/手机号/外链/转账；站外联系/交易用自然口语说“稍后本人联系您”并交还用户。
- 不擅自 `--allow-group`；不绕验证码/风控/熔断；只用 `ego-browser`。
- AI 文案/配图按页面声明；广告/虚构演绎同理，不编造事实、价格、时效或“实拍”体验。
