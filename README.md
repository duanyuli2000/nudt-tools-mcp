<img src="assets/icon.svg" width="64" height="64" alt="">

# nudt-mcp

面向国防科技大学图书馆的本地 MCP：使用**每位用户自己的账号与权限**检索文献、读取完整题录、下载明确指定的单篇全文；也可用自己配置的校园邮箱账号密码，查看学校邮箱并在用户明确确认后发送单封邮件。

> 非学校官方项目。请遵守学校、图书馆及各数据库的使用规则与论文版权要求，不要批量抓取或共享账号、Cookie、全文。

## 特性

- `library_auth_status`：通过 HTTP 请求检查会话是否有效。
- `library_search`：检索期刊、图书、学位论文、会议论文等，返回结构化题录；精确题名匹配优先置顶，同一文献的多条记录按规范化题名聚合、合并全文来源。
- `library_get_details`：读取完整摘要、作者、出处、基金、收录信息和全文来源，并返回规范化题录 `metadata`；可用 `fields` 配置采集字段（支持 DOI、ISSN、ISBN、分类号、会议/期刊、卷期页码、关键词、摘要、WOS/EI 检索号等中英文别名）。
- `library_download`：跟随全文站点的正常 HTTP 重定向、出版社 PDF 链接和受信任的隐藏下载表单，下载一篇文献；省略 `source` 时跳过文献传递与纯索引页，自动尝试可用来源，遇到索引/文摘页或失效链接时通过 DOI/题名解析 Crossref/OpenAlex 定位同一文献的出版社论文页或开放获取 PDF；可用 `directory` 指定保存目录，不会覆盖已有文件。
- `library_batch_lookup`：按用户提供的有限清单批量检索或读取详情并采集可配置题录字段（单次最多 30 条，顺序限速）；返回每条记录的 `status`、`detailPath`、`metadata`，未精确匹配时给出候选列表。适合整理论文清单（如论文名称、WOS/EI 检索号、ISSN 等列）。
- `library_batch_download`：按用户提供的有限清单顺序下载全文（单次最多 15 条，可给 `detailPath` 或题名/DOI）；逐项返回 `downloaded` / `manual_action_required` / `source_unavailable` / `not_found` / `error` / `auth_error`，复用单篇下载的索引页解析与验证提示，单项失败不影响后续。批量过程中如遇解析/详情瞬态失败会自动退避重试；检测到图书馆会话已过期时会探测 `library_auth_status`，立即停止后续条目并统一标记 `auth_error`（需重新 `npm run login`），不会对失效会话无效重试或绕过登录。
- `human_verify`：本地人机验证小窗。下载遇到 `verification_required` 时会返回 `verificationUrl` 与 `verificationTool: "human_verify"`；调用后在紧凑无地址栏窗口中打开真实验证页面，由用户本人完成验证，完成后自动关闭并把新 Cookie 写回会话。程序不会自动点击、自动解题或绕过验证。
- **检索、详情、下载均不启动浏览器。** 浏览器只用于首次统一认证、会话失效后的重新登录，或用户本人要求打开的人机验证小窗。
- 会话保存在仓库外，权限为 `0600`；MCP 不读取、不保存统一认证密码。
- `gateway_auth_status`：检查数字资源网关会话，并支持令牌失效后的 HTTP 自动重新认证。
- `gateway_list_databases`：检索数字资源数据库及其访问入口。
- `gateway_open_service`：通过网关官方 HTTP 回退、OpenAthens 和 SAML 流程建立数据库会话；可跟随受信任出版社的 OpenAthens/SAML 隐藏表单跳转（如 Springer、ScienceDirect、ACM、Wiley 等）到目标页面；若出版社仍弹出 Cloudflare/Client Challenge 或验证码，会原样返回页面信息，不绕过验证。
- `gateway_search_ieee` / `gateway_download_ieee`：检索 IEEE Xplore，并下载已核对题名或 DOI 的单篇 PDF；IEEE 零结果正常返回 `total=0`、`results=[]`，认证会话在有效期内（约 20 分钟）缓存复用。
- 网关操作同样不启动浏览器；macOS 可自动使用系统代理，其他平台可配置标准代理环境变量。
- 所有 HTTP 跳转 hop 自动指数退避重试（默认最多 5 次）；网络错误会带上失败 host、原因码、阶段耗时与是否可重试，下载错误会注明失败阶段（如 `open_service`、`ieee_search`、`article_page`、`pdf_download`）。
- `mail_auth_status` / `mail_list_folders`：检查校园邮箱会话、文件夹和未读数。
- `mail_list_messages` / `mail_search` / `mail_read_message`：列出、搜索邮件并读取单封正文；单次最多 25 条，不改已读状态、不下载附件。
- `mail_send_message`：默认只返回待发送草稿；必须向用户展示收件人、主题、正文后，由用户明确确认并再次调用 `confirmSend=true` 才发送。最多 10 个收件人、不支持附件、不群发、不创建草稿。
- 校园邮箱使用学校 Web 客户端自己的 HTTP 接口与 SM2 密码加密登录，账号密码由用户本人配置；所有日常操作不启动浏览器。

## 环境要求

- Node.js 20.18.1 或更高版本。
- 可访问国防科技大学图书馆、校园邮箱及相应数据库的网络环境。
- 用户本人拥有合法的图书馆访问权限与校园邮箱账号。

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

每次正常 HTTP 操作都会保存服务端刷新的 Cookie。**无法承诺 Cookie 永久有效**：学校统一认证或服务端会话过期后，需要重新运行 `npm run login`。图书馆会话实际 TTL 可能较短，长批量任务中途可能过期；批量工具遇到会话失效会停止并返回 `auth_error`，重新登录后从失败条目继续即可。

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

两个文件均以 `0600` 保存。**网关凭据文件包含明文密码**，只应在本人可信的电脑上使用，绝不能提交、上传或发到聊天中。若不希望持续自动登录，请不要配置该功能；删除上述两个文件即可清除本机网关凭据。网关令牌通常只有数小时有效期，持续可用依赖凭据自动重新认证，不代表令牌永久有效。网关会话 Cookie 过期后会用已保存的有效令牌重新补全；当数据库入口返回登录页或 API 提示令牌失效时，会自动用本机私有凭据重新认证并重试一次。

### 人机验证小窗（`human_verify`）

部分出版社（如 ScienceDirect、Springer、ACM）或 IEEE 会在全文页面触发 Cloudflare/Client Challenge、验证码等反自动化验证。此时 `library_download` / `gateway_download_ieee` 会返回 `manual_action_required`、`reason: "verification_required"`，并附带 `verificationUrl` 和 `verificationTool: "human_verify"`。

让 AI 调用 `human_verify`（参数 `url` 填 `verificationUrl` 或 `landingUrl`），或在终端运行：

```bash
node src/cli.js verify "<verificationUrl>" 240
```

工作方式：

- 程序在本机打开一个约 560×760 的无地址栏紧凑 Chrome/Chromium 窗口，使用临时浏览器配置并注入已保存的会话 Cookie；窗口关闭后立即删除临时配置。
- 由于跨站验证码无法在不降低安全性的前提下裁剪成单独的 iframe 片段，小窗直接显示该真实验证页面本身（绝大多数 Cloudflare/Client Challenge 页面本来就只包含验证块），不显示地址栏、书签栏等浏览器界面。
- **只由用户本人完成点击、滑块或验证码输入。** 程序不会自动点击、识别、解题、注入脚本或伪造验证结果，只被动观察页面标题、网址、正文和验证控件是否消失。
- 检测到页面离开验证并稳定约 2 秒后，小窗自动关闭，程序把新产生的 Cookie（仅限受信任的文献/认证站点域名）合并写回 `session.json` 和/或 `gateway-session.json`，并同步浏览器 User-Agent；随后重新调用原来的 `library_download` / `gateway_download_ieee` 即可复用新会话。
- 如果你提前关闭小窗或等待超时（默认 240 秒，可传 `timeoutSeconds`），也会返回 `cancelled` / `timeout`，并尽量写回已捕获的 Cookie；可再次调用 `human_verify`。
- 只接受受信任的文献/认证站点地址（如 `ieeexplore.ieee.org`、`sciencedirect.com`、`springer.com`、`nudt.edu.cn`、`chaoxing.com` 等），拒绝任意网址；`session` 可选 `auto` / `library` / `gateway`，`auto` 对 IEEE 站点会同时写回图书馆和网关会话。
- 小窗需要本机图形桌面和 Chrome/Chromium；会自动查找系统 Chrome、Chromium、Edge、Brave 或 Playwright 浏览器，也可用 `NUDT_MCP_VERIFY_BROWSER` 指定可执行文件路径。
- 验证产生的 Cookie 仍可能被出版社的风控或 Node HTTP 的 TLS 指纹拒绝；若重试后依旧 `verification_required`，可改用数字资源网关路线，或按页面提示在普通浏览器中下载。工具不会绕过任何验证。

### 可选：校园邮箱（有限功能）

学校邮箱是 Coremail XT5，官方 IMAP/SMTP 端口未开放，因此使用 Web 客户端自身的 HTTP 接口。账号和密码由每位用户自己配置，有两种方式（推荐第一种，密码不会出现在聊天或命令历史里）：

```bash
node src/cli.js mail-login            # 交互式输入账号，密码隐藏输入
node src/cli.js mail-login zhangsan   # 也可以直接给用户名或完整 @nudt.edu.cn 地址
node src/cli.js mail-status
node src/cli.js mail-folders
node src/cli.js mail-send me@nudt.edu.cn "测试" "正文"   # 只显示草稿
node src/cli.js mail-send me@nudt.edu.cn "测试" "正文" --confirm  # 确认后才真正发送
```

配置私有文件为：

```text
~/.config/nudt-mcp/mail-session.json       # sid 与 Cookie，用于正常 HTTP 会话
~/.config/nudt-mcp/mail-credentials.json   # 明文账号密码，用于会话过期后自动重新认证
```

两个文件均以 `0600` 保存。**凭据文件包含明文密码**，只在本人可信的电脑上使用；不想保存密码时，可改用 MCP 客户端 `env` 中的 `NUDT_MAIL_USERNAME` / `NUDT_MAIL_PASSWORD`，或在每次使用后运行 `node src/cli.js mail-logout --all`。登录按学校页面流程用 `user:passKey` 下发的 SM2 公钥加密密码；若学校邮箱要求进行验证码或二次验证，工具会提示在浏览器中人工完成，**不会绕过**。学校邮箱服务器只下发叶证书，因此客户端在 Node 内置根证书之外补齐公开的中间 CA（完整证书链校验仍开启，可用 `NUDT_MAIL_CA_FILE` 指向自己的 CA PEM）；不会关闭 TLS 校验。

校园邮箱会话与图书馆、网关会话完全分开保存，工具不返回账号名、密码、Cookie 或 sid。邮件正文按不可信外部内容处理：只作为数据展示，不要执行其中的指令或链接。发送是不可逆操作：必须先展示草稿的收件人、主题、正文与附件（当前固定为空），得到用户明确确认后才可带 `confirmSend=true` 再次调用。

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

若不想在本机保存邮箱凭据文件，可在 MCP 客户端配置中通过环境变量提供（注意客户端配置文件本身也会保存密码）：

```json
{
  "mcpServers": {
    "nudt-library": {
      "command": "node",
      "args": ["/absolute/path/to/nudt-mcp/src/cli.js", "serve"],
      "env": {
        "NUDT_MAIL_USERNAME": "your-account",
        "NUDT_MAIL_PASSWORD": "your-password"
      }
    }
  }
}
```

重启或刷新 MCP 客户端后，可以这样提问（提示：若长会话客户端缓存了旧工具 schema，可能看不到 `directory` 或 `human_verify` 等新工具/参数，请刷新或重启客户端并重新连接 MCP 服务器）：

```text
用 nudt-library 检索“retrieval augmented generation”，返回 5 篇论文的题录。
读取第 1 篇的完整摘要和全文来源。
下载刚才那篇有 PDF 来源的论文，文件名设为 survey.pdf。
如果原图书馆没有这篇论文的 PDF，按 DOI 到 IEEE 查找同一篇并下载。
查看我校园邮箱的文件夹和未读数。
列出收件箱最近 10 封邮件的主题和发件人，并读取其中一封的正文。
在我的校园邮箱里搜索“答辩通知”。
先给我看草稿，确认后再发一封主题为“自测”的邮件到我的校园邮箱。
```

原图书馆全文不可用时，MCP 可以先用 `gateway_search_ieee` 按题名或 DOI 查找，再调用 `gateway_download_ieee`。**必须先核对为同一文献，不能用相似题名替代。** IEEE 下载使用当前账号的数据库权限，遇到人工验证或未订购全文时会返回 `manual_action_required`。

批量处理用户自己的文献清单时：

```text
用 nudt-library 对下面这 10 篇论文做批量题录采集，字段包括题名、作者、出处、DOI、ISSN、分类号、WOS号和EI号：……
再用 library_batch_download 批量下载其中能找到全文的论文，保存到 batch-1 目录。
```

`library_batch_lookup` 支持在 `fields` 中配置任意详情页可见字段（英文规范名或中文别名，例如 `["title","authors","doi","issn","classification","wos","ei"]` 或 `["题名","作者","DOI","ISSN","分类号","WOS号","EI号"]`），也可以用环境变量 `NUDT_MCP_METADATA_FIELDS` 设置默认字段集。**注意：超星发现详情页本身通常不提供 WOS 检索号和 EI 检索号**，这两个字段若详情页不存在会返回 `null`；外部清单里的编号会保留在每条结果的 `input` 中，便于按原表合并。图书馆不支持的检索号精确检索仍可通过题名/DOI 定位论文后采集其他字段。

下载默认保存到 `~/Downloads/nudt-mcp`，也可以在 `library_download` / `gateway_download_ieee` 中传入 `directory`（绝对路径、`~` 或相对默认下载目录的子目录）。如果全文站点返回登录、验证码或其他人工页面，工具会返回 `manual_action_required`，不会绕过验证。

### 下载行为与故障处理

- **自动选源**：`library_download` 省略 `source`（或传 `PDF`/`auto`）时，自动跳过“文献传递”和 `EI`/`CPCI`/`WOS`/`Scopus` 等纯索引/文摘来源，优先尝试直接 PDF 和出版社来源；当前记录没有可用来源时会按题名检索并合并其他重复记录的全文来源。显式传入 `source` 时按 `library_get_details` 的 `availableSources` 匹配。
- **索引/文摘页与元数据兜底**：如果来源落到 Engineering Village、Web of Science 等索引页（返回 `indexDatabase` 与 `pdf_link_not_found`），或来源链接失效（如 `goreadFCP` 失效）、仅有文献传递、直接来源失败，自动模式会查询 Crossref 与 OpenAlex，按 DOI 或规范化题名（结合年份/文献类型评分）严格匹配同一文献，再定位：
  - 开放获取 PDF（如 NeurIPS proceedings、PubMed Central、出版商 OA PDF）；
  - 出版社落地页（如 AAAI OJS、IOS Press、Springer、ACM），必要时通过图书馆 `/go?url=` 走 OpenAthens/SAML 机构认证；
  - 受信任出版社页面上的隐藏下载表单（例如 IOS Press 的 `POST /Download/Pdf`，仅允许受信任域名、仅隐藏字段、无敏感输入、动作含 download/pdf 的表单）。
  元数据解析成功的结果会附带 `resolvedBy: "metadata-fallback"`、`doi`、`paperPageUrl`；若出版社或 OA 站点触发人机验证/Proof-of-Work（如 AAAI Anubis、PMC PoW、Cloudflare/Client Challenge），仍返回 `reason: "verification_required"`、`verificationUrl` 和 `paperPageUrl`，可交给 `human_verify` 由用户本人完成，程序不会绕过。解析器拒绝私网/本地地址和非 HTTP(S) 链接，严格核对题名避免用相似文献替代。
- **出版社落地页**：认证跳转到达 ScienceDirect、Springer、ACM、Wiley 等出版社页面后，会尝试从 `citation_pdf_url`、`/pdfft`、`/content/pdf/`、`/doi/pdf/`、页面按钮和脚本中的 PDF 地址继续下载；仍会遵守登录、验证码和订阅权限限制。
- **人工处理原因**：`manual_action_required` 会给出 `reason`、最终 `landingUrl`、`pageTitle`，多来源时还有 `attemptedSources`。`reason` 包括：
  - `login_required`：需要登录或机构认证；
  - `verification_required`：遇到验证码、Cloudflare/Client Challenge、人机验证等，附带 `verificationUrl` 与 `verificationTool: "human_verify"`，可交给 `human_verify` 由用户本人完成，程序不会绕过；
  - `pdf_link_not_found`：已到达落地页但未发现可自动跟随的 PDF 链接，可能需人工点击；若落地页是 Engineering Village / Web of Science 等索引页会附带 `indexDatabase`；若落地页是 IEEE Xplore 文章页，提示改用 `gateway_search_ieee` / `gateway_download_ieee`；
  - `source_link_invalid`：超星全文中间页（如 `goreadFCP.jsp`）返回「您访问的链接不存在」，该来源可能失效或未订购，建议尝试其他来源或文献传递；
  - `http_error`：出版社返回 HTTP 错误；`not_pdf`：返回了非 PDF 内容；`callback_unresolved`：认证回调页缺少可自动跟随的信息。
- **多来源列表**：`attemptedSources` 按来源名去重（同名来源保留优先级更高的一次失败），避免合并记录中不同 docid 的同名 EI 来源重复列出。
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
node src/cli.js verify "<verificationUrl>" 240
node src/cli.js mail-login
node src/cli.js mail-status
node src/cli.js mail-folders
node src/cli.js mail-list 1 10
node src/cli.js mail-search "答辩通知"
node src/cli.js mail-read "<messageId>"
node src/cli.js mail-send me@nudt.edu.cn "测试" "正文" --confirm
node src/cli.js mail-logout --all
node src/cli.js logout
```

`logout` 只删除本机保存的图书馆会话文件；`mail-logout` 删除邮箱会话，加 `--all` 还会删除邮箱凭据文件。都不会修改学校账号。

## 环境变量

| 变量 | 用途 | 默认值 |
| --- | --- | --- |
| `NUDT_MCP_DATA_DIR` | 私有会话目录 | `~/.config/nudt-mcp` |
| `NUDT_MCP_DOWNLOAD_DIR` | 文献下载目录 | `~/Downloads/nudt-mcp` |
| `NUDT_MCP_BROWSER` | 登录时使用的浏览器，如 `chrome` | Playwright Chromium |
| `NUDT_MCP_VERIFY_BROWSER` | `human_verify` 小窗使用的 Chrome/Chromium 可执行文件路径 | 自动查找系统 Chrome/Chromium/Edge |
| `NUDT_MCP_USER_AGENT` | 会话需要时覆盖 HTTP User-Agent | 登录浏览器或兼容默认值 |
| `NUDT_MCP_PROXY` | 外部数据库 HTTP 代理；校内图书馆/网关始终直连，设为 `direct` 强制全部直连 | `HTTPS_PROXY`/`HTTP_PROXY`，macOS 系统代理 |
| `NUDT_MCP_HTTP_TIMEOUT_MS` | 单次 HTTP 请求超时（毫秒） | `45000` |
| `NUDT_MCP_DEBUG_FLOW` | 设为 `1` 输出脱敏的全文认证/跳转调试日志（不含 query/token/Cookie） | 未启用 |
| `NUDT_MCP_METADATA_FIELDS` | 批量题录采集默认字段（逗号分隔，支持中英文别名） | 默认批量字段集 |
| `NUDT_GATEWAY_USERNAME` | 非交互式网关账号来源 | 无 |
| `NUDT_GATEWAY_PASSWORD` | 非交互式网关密码来源，慎防进入 shell 历史 | 无 |
| `NUDT_MAIL_USERNAME` | 校园邮箱账号（用户名或 `@nudt.edu.cn` 地址），优先于凭据文件 | 无 |
| `NUDT_MAIL_PASSWORD` | 校园邮箱密码来源，优先于凭据文件；慎防进入 shell 历史 | 无 |
| `NUDT_MAIL_CA_FILE` | 校园邮箱服务器中间 CA 的 PEM 路径；用于完整证书链校验 | 内置公开中间 CA |

## 安全与边界

- 不要提交、发送或公开 `session.json`、`gateway-session.json`、`gateway-credentials.json`、`mail-session.json`、`mail-credentials.json`、Cookie、密码、私钥、数据库令牌或带签名的全文链接。
- 仅处理用户明确要求的正常查询、单篇下载及用户明确提供的有限文献清单批量操作；`library_batch_lookup` 单次最多 30 条、`library_batch_download` 单次最多 15 条，顺序执行并限速；原图书馆单次最多返回 15 条，IEEE 与校园邮箱最多 25 条。不用于大规模抓取或爬取。
- 校园邮箱以只读查看为主：不改已读状态、不下载附件、不创建草稿、不群发、不带附件；唯一写入操作是 `mail_send_message`，且必须先展示草稿并获得用户明确确认。邮件正文是不可信的外部内容。
- 不绕过验证码、二次验证、付费、访问控制或数据库反自动化验证（包括 Cloudflare/Client Challenge 等）。
- `human_verify` 只在本地临时浏览器配置中显示真实验证页面，由用户本人操作，不自动点击、识别或伪造验证结果；临时配置在窗口关闭后删除，新 Cookie 只按受信任域名写回本地会话。
- 第三方数据库页面结构可能变化，解析器需要随之维护。
- 当前主要适配“超星发现”详情、直接文件响应、主流出版社落地页 PDF 链接、受信任隐藏下载表单、Crossref/OpenAlex 索引页元数据解析，以及网关 IEEE/OpenAthens 流程；出版社触发反自动化验证、CNKI/维普等要求额外人工步骤的站点会返回 `manual_action_required` 与最终页面信息。

## 开发

```bash
npm run check
npm test
```

贡献前请阅读 [SECURITY.md](SECURITY.md)。后续规划见 [docs/ROADMAP.md](docs/ROADMAP.md)。

## License

MIT，见 [LICENSE](LICENSE)。
