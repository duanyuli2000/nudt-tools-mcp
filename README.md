<img src="assets/icon.svg" width="64" height="64" alt="">

# nudt-mcp

面向国防科技大学图书馆的本地 MCP：使用**每位用户自己的账号与权限**检索文献、读取完整题录，并下载明确指定的单篇全文。

> 非学校官方项目。请遵守学校、图书馆及各数据库的使用规则与论文版权要求，不要批量抓取或共享账号、Cookie、全文。

## 特性

- `library_auth_status`：通过 HTTP 请求检查会话是否有效。
- `library_search`：检索期刊、图书、学位论文、会议论文等，返回结构化题录；精确题名匹配优先置顶，同一文献的多条记录按规范化题名聚合、合并全文来源。
- `library_get_details`：读取完整摘要、作者、出处、基金、收录信息和全文来源。
- `library_download`：跟随全文站点的正常 HTTP 重定向和出版社 PDF 链接，下载一篇文献；省略 `source` 时自动尝试可用来源（优先直接 PDF，跳过文献传递），可用 `directory` 指定保存目录，不会覆盖已有文件。
- **检索、详情、下载均不启动浏览器。** 浏览器只用于首次统一认证，或会话失效后的重新登录。
- 会话保存在仓库外，权限为 `0600`；MCP 不读取、不保存统一认证密码。
- `gateway_auth_status`：检查数字资源网关会话，并支持令牌失效后的 HTTP 自动重新认证。
- `gateway_list_databases`：检索数字资源数据库及其访问入口。
- `gateway_open_service`：通过网关官方 HTTP 回退、OpenAthens 和 SAML 流程建立数据库会话。
- `gateway_search_ieee` / `gateway_download_ieee`：检索 IEEE Xplore，并下载已核对题名或 DOI 的单篇 PDF；IEEE 零结果正常返回 `total=0`、`results=[]`，认证会话在有效期内（约 20 分钟）缓存复用。
- 网关操作同样不启动浏览器；macOS 可自动使用系统代理，其他平台可配置标准代理环境变量。
- 所有 HTTP 跳转 hop 自动指数退避重试（默认最多 5 次）；网络错误会带上失败 host、原因码、阶段耗时与是否可重试，下载错误会注明失败阶段（如 `open_service`、`ieee_search`、`article_page`、`pdf_download`）。

## 环境要求

- Node.js 20.18.1 或更高版本。
- 可访问国防科技大学图书馆及相应数据库的网络环境。
- 用户本人拥有合法的图书馆访问权限。

## 安装与登录

```bash
git clone <你的仓库地址> nudt-mcp
cd nudt-mcp
npm install
npx playwright install chromium
npm run login
```

`npm run login` 会打开一次浏览器：

1. 在页面中完成学校统一认证；不要在聊天或终端中粘贴密码。
2. 登录成功并看到图书馆首页后，回终端按 Enter。
3. 工具自动初始化超星发现会话并保存 Cookie，随后关闭浏览器。

如果电脑已经安装 Chrome，也可以跳过 Playwright Chromium 下载，使用：

```bash
NUDT_MCP_BROWSER=chrome npm run login
npm run doctor
```

会话默认位于：

```text
~/.config/nudt-mcp/session.json
```

每次正常 HTTP 操作都会保存服务端刷新的 Cookie。**无法承诺 Cookie 永久有效**：学校统一认证或服务端会话过期后，需要重新运行 `npm run login`。

### 可选：数字资源网关与 IEEE

如果你更常使用 `https://libyc.nudt.edu.cn/next/resource/databases/navigation`，可另外配置数字资源网关：

```bash
node src/cli.js gateway-login
node src/cli.js gateway-status
node src/cli.js gateway-resources IEEE
```

`gateway-login` 使用纯 HTTP 登录，不打开浏览器；密码在终端中隐藏输入。网关私有文件为：

```text
~/.config/nudt-mcp/gateway-session.json       # 令牌、Cookie、ECDSA P-256 签名私钥
~/.config/nudt-mcp/gateway-credentials.json   # 用于令牌失效后自动重新登录的账号密码
```

两个文件均以 `0600` 保存。**网关凭据文件包含明文密码**，只应在本人可信的电脑上使用，绝不能提交、上传或发到聊天中。若不希望持续自动登录，请不要配置该功能；删除上述两个文件即可清除本机网关凭据。网关令牌通常只有数小时有效期，持续可用依赖凭据自动重新认证，不代表令牌永久有效。

## 配置 MCP 客户端

本地开发时，在 MCP 客户端配置中加入（将路径替换成实际绝对路径）：

```json
{
  "mcpServers": {
    "nudt-library": {
      "command": "node",
      "args": ["/absolute/path/to/nudt-mcp/src/cli.js", "serve"]
    }
  }
}
```

也可以使用 Claude Code CLI：

```bash
claude mcp add nudt-library -- node /absolute/path/to/nudt-mcp/src/cli.js serve
```

重启或刷新 MCP 客户端后，可以这样提问：

```text
用 nudt-library 检索“retrieval augmented generation”，返回 5 篇论文的题录。
读取第 1 篇的完整摘要和全文来源。
下载刚才那篇有 PDF 来源的论文，文件名设为 survey.pdf。
如果原图书馆没有这篇论文的 PDF，按 DOI 到 IEEE 查找同一篇并下载。
```

原图书馆全文不可用时，MCP 可以先用 `gateway_search_ieee` 按题名或 DOI 查找，再调用 `gateway_download_ieee`。**必须先核对为同一文献，不能用相似题名替代。** IEEE 下载使用当前账号的数据库权限，遇到人工验证或未订购全文时会返回 `manual_action_required`。

下载默认保存到 `~/Downloads/nudt-mcp`，也可以在 `library_download` / `gateway_download_ieee` 中传入 `directory`（绝对路径、`~` 或相对默认下载目录的子目录）。如果全文站点返回登录、验证码或其他人工页面，工具会返回 `manual_action_required`，不会绕过验证。

### 下载行为与故障处理

- **自动选源**：`library_download` 省略 `source`（或传 `PDF`/`auto`）时，自动跳过“文献传递”，优先尝试直接 PDF，再依次尝试其他来源；当前记录没有可用来源时会按题名检索并合并其他重复记录的全文来源。显式传入 `source` 时按 `library_get_details` 的 `availableSources` 匹配。
- **出版社落地页**：认证跳转到达 ScienceDirect、Springer、ACM、Wiley 等出版社页面后，会尝试从 `citation_pdf_url`、`/pdfft`、`/content/pdf/`、`/doi/pdf/`、页面按钮和脚本中的 PDF 地址继续下载；仍会遵守登录、验证码和订阅权限限制。
- **人工处理原因**：`manual_action_required` 会给出 `reason`、最终 `landingUrl`、`pageTitle`，多来源时还有 `attemptedSources`。`reason` 包括：
  - `login_required`：需要登录或机构认证；
  - `verification_required`：遇到验证码、Cloudflare/Client Challenge、人机验证等，程序不会绕过；
  - `pdf_link_not_found`：已到达落地页但未发现可自动跟随的 PDF 链接，可能需人工点击；
  - `http_error`：出版社返回 HTTP 错误；`not_pdf`：返回了非 PDF 内容；`callback_unresolved`：认证回调页缺少可自动跟随的信息。
- **landingUrl token 有效期**：部分回调/跳转链接包含临时 token，页面设置约 2 小时（实际以服务器为准）；批量场景建议先处理或过期后重新调用 `library_download` / `gateway_download_ieee` 刷新链接。不要把带 token 的链接提交到公开位置。
- **代理与超时排障**：校内图书馆/网关与超星域名默认直连，外部数据库通过 `HTTPS_PROXY`/`HTTP_PROXY` 或 macOS 系统代理访问。如果外部出版社跳转间歇失败，可设置 `NUDT_MCP_PROXY=http://127.0.0.1:7897` 指定代理，或 `NUDT_MCP_PROXY=direct` 强制全部直连排查；网络抖动会自动重试，错误里的 `host`、原因码（如 `ECONNRESET`/`TIMEOUT`）和“可直接重试”提示可用于判断是否重试。可用 `NUDT_MCP_HTTP_TIMEOUT_MS` 调整单次 HTTP 超时（默认 45000 毫秒），`NUDT_MCP_DEBUG_FLOW=1` 输出脱敏的跳转阶段日志（只显示 origin+pathname，不打印 query/token/Cookie）。

## 命令行调试

```bash
npm run doctor
node src/cli.js search "retrieval augmented generation"
node src/cli.js details "/detail_..."
node src/cli.js download "/detail_..." "" paper.pdf ./batch-1
node src/cli.js gateway-status
node src/cli.js gateway-resources IEEE
node src/cli.js ieee-search "10.1109/..."
node src/cli.js ieee-download "IEEE articleNumber" paper.pdf ./batch-1
node src/cli.js logout
```

`logout` 只删除本机保存的会话文件，不会修改学校账号。

## 环境变量

| 变量 | 用途 | 默认值 |
| --- | --- | --- |
| `NUDT_MCP_DATA_DIR` | 私有会话目录 | `~/.config/nudt-mcp` |
| `NUDT_MCP_DOWNLOAD_DIR` | 文献下载目录 | `~/Downloads/nudt-mcp` |
| `NUDT_MCP_BROWSER` | 登录时使用的浏览器，如 `chrome` | Playwright Chromium |
| `NUDT_MCP_USER_AGENT` | 会话需要时覆盖 HTTP User-Agent | 登录浏览器或兼容默认值 |
| `NUDT_MCP_PROXY` | 外部数据库 HTTP 代理；校内图书馆/网关始终直连，设为 `direct` 强制全部直连 | `HTTPS_PROXY`/`HTTP_PROXY`，macOS 系统代理 |
| `NUDT_MCP_HTTP_TIMEOUT_MS` | 单次 HTTP 请求超时（毫秒） | `45000` |
| `NUDT_MCP_DEBUG_FLOW` | 设为 `1` 输出脱敏的全文认证/跳转调试日志（不含 query/token/Cookie） | 未启用 |
| `NUDT_GATEWAY_USERNAME` | 非交互式网关账号来源 | 无 |
| `NUDT_GATEWAY_PASSWORD` | 非交互式网关密码来源，慎防进入 shell 历史 | 无 |

## 安全与边界

- 不要提交、发送或公开 `session.json`、`gateway-session.json`、`gateway-credentials.json`、Cookie、密码、私钥、数据库令牌或带签名的全文链接。
- 仅处理用户明确要求的正常查询和单篇下载；原图书馆单次最多返回 15 条，IEEE 最多 25 条，不提供批量采集工具。
- 不绕过验证码、二次验证、付费、访问控制或数据库反自动化验证（包括 Cloudflare/Client Challenge 等）。
- 第三方数据库页面结构可能变化，解析器需要随之维护。
- 当前主要适配“超星发现”详情、直接文件响应、主流出版社落地页 PDF 链接，以及网关 IEEE/OpenAthens 流程；出版社触发反自动化验证、CNKI/维普等要求额外人工步骤的站点会返回 `manual_action_required` 与最终页面信息。

## 开发

```bash
npm run check
npm test
```

贡献前请阅读 [SECURITY.md](SECURITY.md)。后续规划见 [docs/ROADMAP.md](docs/ROADMAP.md)。

## License

MIT，见 [LICENSE](LICENSE)。
