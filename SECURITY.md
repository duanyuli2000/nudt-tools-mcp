# Security Policy

## 不要提交凭据

`session.json`、`gateway-session.json`、`gateway-credentials.json`、Cookie、统一认证密码、网关密码、ECDSA 私钥、数据库令牌和带签名的全文链接都属于敏感信息。项目默认把会话保存在 `~/.config/nudt-mcp/`，而不是仓库内。

`gateway-credentials.json` 为持续自动重新登录保存明文网关账号密码；只有本人可信电脑才应使用此功能。原图书馆 `login` 不保存统一认证密码。

如发现凭据误提交，请立即在学校统一认证中修改密码或注销会话，并联系维护者清除历史记录；仅删除最新版本中的文件不足以撤销泄露。

## 本地会话

- 会话文件必须以 `0600` 保存，目录应尽量使用 `0700`。
- 日志不得输出 Cookie 值、账号名、密码或完整签名 URL。`NUDT_MCP_DEBUG_FLOW=1` 的跳转日志同样只记录 `origin + pathname`，不输出 query/token/Cookie。
- `manual_action_required` 返回的 `landingUrl` 可能含有效期约 2 小时的临时 token（以服务器为准），属于敏感链接；不要公开分享或提交到 issue，过期后重新调用下载工具刷新即可。
- 不要把会话文件上传到 issue、聊天、云盘或其他服务。
- 公共电脑上使用后请运行 `node src/cli.js logout`，并删除 `gateway-session.json` 与 `gateway-credentials.json`。

## 报告漏洞

请通过仓库配置的私密安全报告渠道联系维护者。不要附真实 Cookie、密码、个人账号信息或受版权保护的全文；请使用脱敏后的 HTML 与复现步骤。

## 使用边界

本项目只调用用户本人已获授权的正常图书馆功能，不提供批量抓取、验证码绕过、访问控制绕过或账号共享能力。
