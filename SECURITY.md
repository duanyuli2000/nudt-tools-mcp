# Security Policy

## 不要提交凭据

`session.json`、`gateway-session.json`、`gateway-credentials.json`、`mail-session.json`、`mail-credentials.json`、Cookie、统一认证密码、网关密码、校园邮箱密码、ECDSA 私钥、数据库令牌和带签名的全文链接都属于敏感信息。项目默认把会话保存在 `~/.config/nudt-mcp/`，而不是仓库内。

`gateway-credentials.json` 为持续自动重新登录保存明文网关账号密码；`mail-credentials.json` 同样保存用户自己配置的明文校园邮箱账号密码，用于会话过期后重新认证。只有本人可信电脑才应使用这两个功能。原图书馆 `login` 不保存统一认证密码。若不希望保存邮箱密码，可在 MCP 客户端配置中使用 `NUDT_MAIL_USERNAME` / `NUDT_MAIL_PASSWORD` 环境变量，或运行 `nudt-tools-mcp mail-logout --all` 清除。

如发现凭据误提交，请立即在学校统一认证中修改密码或注销会话，并联系维护者清除历史记录；仅删除最新版本中的文件不足以撤销泄露。

## 本地会话

- 会话文件必须以 `0600` 保存，目录应尽量使用 `0700`。
- 日志不得输出 Cookie 值、账号名、密码或完整签名 URL。`NUDT_MCP_DEBUG_FLOW=1` 的跳转日志同样只记录 `origin + pathname`，不输出 query/token/Cookie。
- `manual_action_required` 返回的 `landingUrl` 可能含有效期约 2 小时的临时 token（以服务器为准），属于敏感链接；不要公开分享或提交到 issue，过期后重新调用下载工具刷新即可。
- 不要把会话文件上传到 issue、聊天、云盘或其他服务。
- `human_verify` 人机验证小窗使用系统临时目录中的一次性浏览器配置：只注入当前已保存的会话 Cookie，不读取或保存统一认证密码；窗口关闭后删除该临时配置。仅把受信任文献/认证站点域名的新 Cookie 合并回本地会话文件，不返回 Cookie 值。
- 公共电脑上使用后请运行 `node src/cli.js logout`、`node src/cli.js mail-logout --all`，并删除 `gateway-session.json` 与 `gateway-credentials.json`。

## 报告漏洞

请通过仓库配置的私密安全报告渠道联系维护者。不要附真实 Cookie、密码、个人账号信息或受版权保护的全文；请使用脱敏后的 HTML 与复现步骤。

## 使用边界

本项目只调用用户本人已获授权的正常图书馆、网关与校园邮箱功能，不提供大规模批量抓取、验证码绕过、访问控制绕过或账号共享能力；批量工具仅针对用户明确提供的有限文献清单（单次有硬上限并顺序限速）。元数据兜底仅查询公开的 Crossref/OpenAlex API 定位同一文献的开放获取或出版社页面，不接受私网/本地 URL，不绕过任何登录、付费或反自动化验证。`human_verify` 小窗仅在本地显示真实验证页面并等待用户本人完成，不会自动解题、自动点击验证码或伪造验证结果。校园邮箱工具不改已读状态、不下载附件、不创建草稿、不群发；发送单封纯文本邮件前，必须向用户展示收件人、主题、正文和附件并得到明确确认，工具首次调用只返回草稿。若学校邮箱要求验证码或二次验证，会提示用户到浏览器按页面完成。
