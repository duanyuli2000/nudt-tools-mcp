# NUDT Tools MCP

[English](README.md) | **简体中文**

[![Node.js](https://img.shields.io/badge/node-%E2%89%A520.18.1-brightgreen.svg)](https://nodejs.org)
[![License](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![MCP](https://img.shields.io/badge/MCP-local%20stdio-6b5bd6.svg)](https://modelcontextprotocol.io)

面向国防科技大学图书馆的本地 MCP 服务：使用**每位用户自己的账号与权限**检索文献、读取完整题录、下载明确指定的单篇全文；可选接入数字资源网关、校园邮箱和本地人机验证小窗。

> [!IMPORTANT]
> **非学校官方项目。** 请遵守学校、图书馆及各数据库的使用规则与论文版权要求；不要共享账号、Cookie 或全文，不要用于大规模抓取或爬取。

## 核心能力

- **文献检索与题录**：检索期刊、图书、学位论文、会议论文等；精确题名优先，同一文献的多条记录按规范化题名聚合，合并全文来源；读取完整摘要、作者、出处、基金、收录信息和规范化 `metadata`。
- **全文下载**：跟随正常 HTTP 重定向、出版社 PDF 链接和受信任的隐藏下载表单；自动跳过文献传递/纯索引来源；索引页或失效链接可通过 DOI/题名解析 Crossref/OpenAlex 定位同一文献的出版社页或开放获取 PDF。
- **有限批量处理**：针对用户明确提供的文献清单，提供有硬上限、顺序限速的批量题录采集与批量下载，支持条间退避重试、会话失效立即停止和逐项状态返回。
- **数字资源网关**：检查/自动重新认证网关会话，列出数据库入口，支持 OpenAthens/SAML 流程与 IEEE Xplore 检索/单篇下载。
- **人机验证小窗**：遇到验证码或反自动化挑战时返回 `verification_required`；由用户本人在本地紧凑窗口中完成验证，程序不自动解题或绕过。
- **校园邮箱（可选）**：查看文件夹、邮件列表、搜索、读取正文；发送邮件需展示草稿并获用户明确确认。
- **隐私优先**：会话与凭据只保存在仓库外的用户目录（`0600`），不进入 Git；不读取或保存统一认证密码。

## 环境要求

- Node.js `>= 20.18.1`
- 可访问国防科技大学图书馆、校园邮箱及相应数据库的网络环境
- 用户本人拥有合法的图书馆访问权限与校园邮箱账号
- 仅 `human_verify` 小窗和首次/重新登录需要本机图形桌面与 Chrome/Chromium

## 快速开始

```bash
git clone https://github.com/duanyuli2000/nudt-tools-mcp.git
cd nudt-tools-mcp
npm install
npx playwright install chromium
npm run login
npm run doctor
```

`npm run login` 会打开一次浏览器：

1. 在页面中完成学校统一认证；**不要在聊天或终端中粘贴密码**。
2. 登录成功并看到图书馆首页后，回终端按 Enter。
3. 工具自动初始化超星发现会话并保存 Cookie，随后关闭浏览器。

如果电脑已经安装 Chrome，可跳过 Playwright Chromium 下载：

```bash
NUDT_MCP_BROWSER=chrome npm run login
npm run doctor
```

会话默认位于 `~/.config/nudt-mcp/session.json`，以 `0600` 保存。每次正常 HTTP 操作都会写回服务端刷新的 Cookie，但**无法承诺 Cookie 永久有效**：学校统一认证或服务端会话过期后，需重新运行 `npm run login`。图书馆会话实际 TTL 可能较短，长批量任务中途可能过期；批量工具检测到会话失效会返回 `auth_error` 并停止后续条目，重新登录后从失败条目继续即可。

## 配置 MCP 客户端

本地开发配置示例（将路径替换为实际绝对路径）：

```json
{
  "mcpServers": {
    "nudt-tools-mcp": {
      "command": "node",
      "args": ["/absolute/path/to/nudt-mcp/src/cli.js", "serve"]
    }
  }
}
```

也可以使用 Claude Code CLI：

```bash
claude mcp add nudt-tools-mcp -- node /absolute/path/to/nudt-mcp/src/cli.js serve
```

若不想在本机保存邮箱凭据文件，可通过客户端 `env` 提供（注意客户端配置本身也会保存密码）：

```json
{
  "mcpServers": {
    "nudt-tools-mcp": {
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

配置后重启或刷新 MCP 客户端。**更新代码后也需重启/重新加载 MCP 服务进程**，以加载最新版本；长会话客户端若缓存旧工具 schema，可能看不到新工具或新参数。

## MCP 工具

### 图书馆

| 工具 | 作用 |
| --- | --- |
| `library_auth_status` | 通过 HTTP 请求检查图书馆会话是否有效。 |
| `library_search` | 检索文献并返回结构化题录；按精确题名排序，聚合同题名多记录并合并全文来源。 |
| `library_get_details` | 读取完整题录、摘要、基金、收录信息、全文来源（`availableSources`）与 `metadata`；`fields` 会真正裁剪 `metadata`（支持 DOI、ISSN、ISBN、分类号、会议/期刊、卷期页码、关键词、摘要、WOS/EI 检索号等中英文字段名）。 |
| `library_download` | 下载一篇明确指定的文献；可传 `source`、`filename` 与 `directory`。流式写入私有临时文件，校验 `%PDF-` 头、`%%EOF` 尾与长度后原子提交，失败清理临时文件，不覆盖已有文件。 |
| `library_batch_lookup` | 对用户提供的有限清单批量采集题录（**单次最多 30 条**，顺序限速）。条目可为字符串或对象（`detailPath`/`query`/`title`/`doi`/`fields`/`source`/`filename`/`directory`），支持 `clientId` 与 `externalIds` 并原样保留到结果。逐项返回 `status`（`ok`/`not_found`/`ambiguous_conflict`/`doi_mismatch`/`skipped`/`cancelled`/`auth_error`/`error`）、`detailPath`、`metadata`、`matchReason`、`confidence`、`fieldSources`，未精确匹配时给出候选。 |
| `library_batch_download` | 对有限清单顺序下载全文（**单次最多 15 条**，可给 `detailPath` 或题名/DOI，可选 `source`/`filename`/`directory`、`clientId`、`externalIds`）；逐项返回 `downloaded` / `manual_action_required` / `source_unavailable` / `not_found` / `skipped` / `cancelled` / `error` / `auth_error`，并附带 `errorCategory`、`retryable`、`completed`、`remaining`、`resumeFrom`，支持 MCP 取消与进度通知。 |
| `human_verify` | 打开本地人机验证小窗。优先使用下载工具返回的短期 `verificationId`（也兼容完整或脱敏 URL 回查）；只把新增/变化/删除的 Cookie 写回目标会话。 |

**检索、详情、下载均不启动浏览器。** 浏览器只用于首次统一认证、会话失效后的重新登录，或用户本人要求打开的人机验证小窗。

### 数字资源网关

| 工具 | 作用 |
| --- | --- |
| `gateway_auth_status` | 检查网关会话并返回分类后的 `authState`（`authenticated`、`session_expired`、`verification_required`、`access_denied`、`unexpected_response`、`network_error`）；只在明确 `session_expired` 时自动重新认证。 |
| `gateway_list_databases` | 列出或搜索数字资源数据库及其访问入口。 |
| `gateway_open_service` | 通过网关官方 HTTP 回退、OpenAthens 和 SAML 流程建立数据库会话并返回分类后的 `authState`；可跟随受信任出版社的 SAML/隐藏表单跳转到目标页面；HTTP 200 的登录/验证/权限页不会被缓存为已认证。 |
| `gateway_search_ieee` | 通过网关检索 IEEE Xplore（严格校验 JSON API 响应）；零结果正常返回 `total=0, results=[]`；仅在明确 `session_expired` 时重认证一次。 |
| `gateway_download_ieee` | 按已核对的 IEEE `documentId` 下载单篇 PDF，执行严格文献身份核对以及与 `library_download` 相同的流式 PDF 校验和原子提交。 |

网关操作不启动浏览器；macOS 可自动使用系统代理，其他平台可配置标准代理环境变量。

### 校园邮箱

| 工具 | 作用 |
| --- | --- |
| `mail_auth_status` | 检查校园邮箱会话。 |
| `mail_list_folders` | 列出邮箱文件夹和未读数。 |
| `mail_list_messages` | 列出邮件（单次最多 25 条，不改已读状态）。 |
| `mail_search` | 搜索邮件。 |
| `mail_read_message` | 读取单封邮件正文。 |
| `mail_prepare_message` | 在服务端创建短期一次性草稿（`draftId`，文件 `0600`），规范化并绑定内容哈希；跨 To/Cc/Bcc 去重后收件人合计 ≤ 10，主题 ≤ 200 字符，正文 ≤ 10000 字符；不联网、不发送。 |
| `mail_send_message` | 必须传入 `mail_prepare_message` 返回的 `draftId`；`confirmSend=false`（默认）只返回预览；用户明确确认后传 `confirmSend=true`，一次性消费草稿并单次投递，不自动重试或重放；超时/断线/响应不明确返回 `delivery_unknown`。 |

## 使用示例

重启或刷新 MCP 客户端后，可以直接这样提问：

```text
用 nudt-tools-mcp 检索“retrieval augmented generation”，返回 5 篇论文的题录。
读取第 1 篇的完整摘要和全文来源。
下载刚才那篇有 PDF 来源的论文，文件名设为 survey.pdf。
如果原图书馆没有这篇论文的 PDF，按 DOI 到 IEEE 查找同一篇并下载。
查看我校园邮箱的文件夹和未读数。
列出收件箱最近 10 封邮件的主题和发件人，并读取其中一封的正文。
在我的校园邮箱里搜索“答辩通知”。
先给我看草稿，确认后再发一封主题为“自测”的邮件到我的校园邮箱。
```

批量处理用户自己的文献清单：

```text
用 nudt-tools-mcp 对下面这 10 篇论文做批量题录采集，字段包括题名、作者、出处、DOI、ISSN、分类号、WOS号和EI号：……
再用 library_batch_download 批量下载其中能找到全文的论文，保存到 batch-1 目录。
```

`library_batch_lookup` 的 `fields` 支持英文规范名或中文别名，例如 `["title","authors","doi","issn","classification","wos","ei"]` 或 `["题名","作者","DOI","ISSN","分类号","WOS号","EI号"]`，也可用环境变量 `NUDT_MCP_METADATA_FIELDS` 设置默认字段集。每个请求条目可带 `clientId` 和 `externalIds` 对象（如行号或表格编号），这些外部标识会连同 `input` 原样保留在对应结果中，不会被脱敏逻辑改动。

批量语义：条目顺序执行并受单项时间/重试预算约束（`NUDT_MCP_BATCH_ITEM_TIMEOUT_MS`，默认 180000 毫秒，≥ 1000 生效），避免重试相乘导致总时长失控。遇到认证错误会立即中止，剩余项标为 `skipped`（若已请求 MCP 取消则标为 `cancelled`）；普通来源失败会继续尝试后续来源。结果给出 `completed`、`remaining`、`resumeFrom`，便于用剩余切片续跑；失败项带 `errorCategory` 与 `retryable`。

文献身份判定：DOI 一致为高置信；DOI 冲突禁止合并/下载（`doi_mismatch` / `ambiguous_conflict`）；仅题名相同只返回候选、不自动接受。无 DOI 时必须题名 + 作者 + 年份同时兼容才判为高置信。下载结果附带 `matchReason`、`confidence`、`fieldSources`，每次接受决定都可追溯。

`human_verify` 使用短期 `verificationId`（默认有效期 2 小时，`NUDT_MCP_VERIFY_LINK_TTL_MS`，≥ 60000 毫秒生效）。下载结果默认展示脱敏链接，真实带 token 链接保存在本机 `~/.config/nudt-mcp/verification-links.json`（权限 `0600`），可用 `verificationId`、完整 URL 或脱敏 URL 回查。MCP 文本输出为简短摘要，完整数据放在通过各工具 `outputSchema` 校验的 `structuredContent` 中。

> **注意**：超星发现详情页通常不提供 WOS 检索号和 EI 检索号，详情页不存在时这两个字段返回 `null`；外部清单里的编号会保留在每条结果的 `input` 中，便于按原表合并。图书馆不支持的检索号精确检索仍可通过题名/DOI 定位论文后采集其他字段。

原图书馆全文不可用时，可先用 `gateway_search_ieee` 按题名或 DOI 查找，再调用 `gateway_download_ieee`。**必须先核对为同一文献，不能用相似题名替代。** IEEE 下载使用当前账号的数据库权限，遇到人工验证或未订购全文时返回 `manual_action_required`。

下载默认保存到 `~/Downloads/nudt-mcp`；也可在 `library_download` / `gateway_download_ieee` 中传入 `directory`（绝对路径、`~` 或相对默认下载目录的子目录）。

## 下载行为与故障处理

### 自动选源与元数据兜底

- **自动选源**：`library_download` 省略 `source`（或传 `PDF`/`auto`）时，自动跳过“文献传递”和 `EI`/`CPCI`/`WOS`/`Scopus` 等纯索引/文摘来源，优先尝试直接 PDF 和出版社来源；当前记录没有可用来源时会按题名检索并合并其他重复记录的全文来源。显式传入 `source` 时按 `library_get_details` 的 `availableSources` 匹配。
- **索引页 / 失效链接兜底**：来源落到 Engineering Village、Web of Science 等索引页（返回 `indexDatabase` 与 `pdf_link_not_found`），或来源链接失效（如 `goreadFCP`）、仅有文献传递、直接来源失败时，自动模式查询 Crossref 与 OpenAlex，按 DOI 或规范化题名（结合年份/文献类型评分）严格匹配同一文献，再定位：
  - 开放获取 PDF（如 NeurIPS proceedings、PubMed Central、出版商 OA PDF）；
  - 出版社落地页（如 AAAI OJS、IOS Press、Springer、ACM），必要时通过图书馆 `/go?url=` 走 OpenAthens/SAML 机构认证；
  - 受信任出版社页面上的隐藏下载表单（例如 IOS Press 的 `POST /Download/Pdf`，仅允许受信任域名、仅隐藏字段、无敏感输入、动作含 download/pdf 的表单）。
- **元数据兜底标记**：成功结果附带 `resolvedBy: "metadata-fallback"`、`doi`、`paperPageUrl`。若出版社/OA 站点触发人机验证或 Proof-of-Work（如 AAAI Anubis、PMC PoW、Cloudflare/Client Challenge），返回 `reason: "verification_required"`、`verificationUrl` 和 `paperPageUrl`，可交给 `human_verify`。解析器拒绝私网/本地地址和非 HTTP(S) 链接，严格核对题名，避免用相似文献替代。
- **出版社落地页**：认证跳转到达 ScienceDirect、Springer、ACM、Wiley 等出版社页面后，会尝试从 `citation_pdf_url`、`/pdfft`、`/content/pdf/`、`/doi/pdf/`、页面按钮和脚本中的 PDF 地址继续下载；仍遵守登录、验证码和订阅权限限制。IEEE 开放获取链接如果是 `xplorestaging.ieee.org`，会转换为 IEEE 文章页并优先走网关路线。

### `manual_action_required` 原因

| `reason` | 含义 |
| --- | --- |
| `login_required` | 需要登录或机构认证。 |
| `verification_required` | 遇到验证码、Cloudflare/Client Challenge 或人机验证；附带 `verificationUrl` 与 `verificationTool: "human_verify"`。 |
| `pdf_link_not_found` | 已到达落地页但未发现可自动跟随的 PDF 链接；若为索引页会附带 `indexDatabase`；若为 IEEE Xplore 文章页会提示改用 `gateway_search_ieee` / `gateway_download_ieee`。 |
| `source_link_invalid` | 超星全文中间页（如 `goreadFCP.jsp`）返回「您访问的链接不存在」，该来源可能失效或未订购。 |
| `http_error` | 出版社返回 HTTP 错误。 |
| `not_pdf` | 返回内容不是 PDF。 |
| `callback_unresolved` | 认证回调页缺少可自动跟随的信息。 |

返回通常包含 `reason`、最终 `landingUrl`、`pageTitle`；多来源时还有按来源名去重的 `attemptedSources`。

### 代理与超时排障

- 代理优先级：显式设置 `NUDT_MCP_PROXY` 时始终优先（包括校内域名）；`NUDT_MCP_PROXY=direct` 强制全部直连，其他值作为代理地址。未设置 `NUDT_MCP_PROXY` 时，校内图书馆/网关与超星域名默认直连，外部数据库通过 `HTTPS_PROXY`/`HTTP_PROXY` 或 macOS 系统代理访问。
- 每次重定向都会重新校验协议/允许主机/来源/安全外部 URL，跨源跳转会清理敏感请求头（`Authorization`、`Cookie`、`X-Api-Key`、签名、token、XSRF 等）。仅幂等请求会重试；网关/邮件写入请求及结果不明确的投递绝不重放。
- 幂等请求的网络抖动会自动指数退避重试（默认最多 5 次）；错误中会带失败 `host`、原因码（如 `ECONNRESET`/`TIMEOUT`）、阶段耗时与“可直接重试”提示。
- `NUDT_MCP_HTTP_TIMEOUT_MS` 调整单次 HTTP 超时（默认 `45000` 毫秒）；`NUDT_MCP_DEBUG_FLOW=1` 把脱敏的跳转阶段日志输出到 stderr（只显示 origin+pathname，不打印 query/token/Cookie）。
- `landingUrl` 可能含临时 token（页面设置约 2 小时，实际以服务器为准）；下载输出默认脱敏并返回短期 `verificationId`；过期后重新调用 `library_download` / `gateway_download_ieee` 刷新，不要公开分享带 token 的链接。

## 数字资源网关与 IEEE

如果你更常使用 `https://libyc.nudt.edu.cn/next/resource/databases/navigation`，可另外配置数字资源网关：

```bash
node src/cli.js gateway-login
node src/cli.js gateway-status
node src/cli.js gateway-resources IEEE
```

`gateway-login` 使用纯 HTTP 登录，不打开浏览器；密码在终端中隐藏输入。私有文件位于：

```text
~/.config/nudt-mcp/gateway-session.json       # 令牌、Cookie、ECDSA P-256 签名私钥
~/.config/nudt-mcp/gateway-credentials.json   # 令牌失效后自动重新登录的账号密码
```

两个文件均以 `0600` 保存。**网关凭据文件包含明文密码**，只应在本人可信的电脑上使用，绝不能提交、上传或发到聊天中。若不希望持续自动登录，请不要配置该功能；删除上述两个文件即可清除本机网关凭据。网关令牌通常只有数小时有效期，持续可用依赖凭据自动重新认证；Cookie 过期会用有效令牌补全；API 提示令牌失效或数据库入口返回登录页时，会自动用本机私有凭据重新认证并重试一次。

`gateway_open_service` 会跟随受信任出版社（Springer、ScienceDirect、ACM、Wiley 等）的 OpenAthens/SAML 隐藏表单；若出版社仍弹出 Cloudflare/Client Challenge 或验证码，会原样返回页面信息（`title`、`finalUrl` 等），**不绕过验证**。

## 人机验证小窗（`human_verify`）

部分出版社（如 ScienceDirect、Springer、ACM）或 IEEE 会在全文页面触发 Cloudflare/Client Challenge、验证码等反自动化验证。此时 `library_download` / `gateway_download_ieee` 返回 `manual_action_required`、`reason: "verification_required"`，并附带 `verificationUrl` 和 `verificationTool: "human_verify"`。

让 AI 调用 `human_verify`（参数 `url` 填 `verificationUrl` 或 `landingUrl`），或在终端运行：

```bash
node src/cli.js verify "<verificationUrl>" 240
```

工作方式：

- 在本机打开约 560×760 的无地址栏紧凑 Chrome/Chromium 窗口，使用临时浏览器配置并注入已保存的会话 Cookie；窗口关闭后删除临时配置。
- 由于跨站验证码无法在不降低安全性的前提下裁剪为单独 iframe，小窗直接显示真实验证页面本身（绝大多数 Cloudflare/Client Challenge 页面只包含验证块），不显示地址栏、书签栏。
- **只由用户本人完成点击、滑块或验证码输入。** 程序不自动点击、识别、解题、注入脚本或伪造结果，只被动观察页面是否离开验证。
- 检测到页面离开验证并稳定约 2 秒后自动关闭，把新 Cookie（仅限受信任的文献/认证站点域名）合并写回 `session.json` 和/或 `gateway-session.json`，同步浏览器 User-Agent；随后重新调用 `library_download` / `gateway_download_ieee` 即可复用。
- 提前关闭小窗或等待超时（默认 240 秒，可传 `timeoutSeconds`）会返回 `cancelled` / `timeout`，并尽量写回已捕获的 Cookie；可再次调用 `human_verify`。
- 只接受受信任的文献/认证站点地址（如 `ieeexplore.ieee.org`、`sciencedirect.com`、`springer.com`、`nudt.edu.cn`、`chaoxing.com` 等），拒绝任意网址；`session` 可为 `auto` / `library` / `gateway`，`auto` 对 IEEE 站点会同时写回图书馆和网关会话。
- 需要本机图形桌面和 Chrome/Chromium；自动查找系统 Chrome、Chromium、Edge、Brave 或 Playwright 浏览器，也可用 `NUDT_MCP_VERIFY_BROWSER` 指定可执行文件路径。
- 验证产生的 Cookie 仍可能被出版社风控或 Node HTTP 的 TLS 指纹拒绝；若重试后依旧 `verification_required`，可改用数字资源网关路线，或按页面提示在普通浏览器中下载。工具不会绕过任何验证。

## 校园邮箱（可选）

学校邮箱是 Coremail XT5，官方 IMAP/SMTP 端口未开放，因此使用 Web 客户端自身的 HTTP 接口。账号和密码由每位用户自己配置，推荐交互式登录（密码不会出现在聊天或命令历史里）：

```bash
node src/cli.js mail-login            # 交互式输入账号，密码隐藏输入
node src/cli.js mail-login zhangsan   # 也可给用户名或完整 @nudt.edu.cn 地址
node src/cli.js mail-status
node src/cli.js mail-folders
node src/cli.js mail-send me@nudt.edu.cn "测试" "正文"              # 准备草稿并显示预览（不联网发送）
node src/cli.js mail-send --confirm "<draftId>"                     # 确认后一次性发送
```

私有文件位于：

```text
~/.config/nudt-mcp/mail-session.json       # sid 与 Cookie，用于正常 HTTP 会话
~/.config/nudt-mcp/mail-credentials.json   # 会话过期后自动重新认证的账号密码
~/.config/nudt-mcp/mail-drafts.json        # 短期一次性草稿（默认 TTL 15 分钟），权限 0600
~/.config/nudt-mcp/verification-links.json # verificationId 到真实验证链接的短期映射，权限 0600
```

两个文件均以 `0600` 保存。**凭据文件包含明文密码**，只在本人可信电脑上使用；不想保存密码时可改用 MCP 客户端 `env` 中的 `NUDT_MAIL_USERNAME` / `NUDT_MAIL_PASSWORD`，或使用后运行 `node src/cli.js mail-logout --all`。

登录按学校页面流程用 `user:passKey` 下发的 SM2 公钥加密密码；若邮箱要求验证码或二次验证，会提示在浏览器中人工完成，**不会绕过**。学校邮箱服务器只下发叶证书，因此客户端在 Node 内置根证书之外补齐公开中间 CA（完整证书链校验仍开启；可用 `NUDT_MAIL_CA_FILE` 指向自己的 CA PEM），不会关闭 TLS 校验。

邮箱会话与图书馆、网关会话完全分开保存，工具不返回账号名、密码、Cookie 或 sid。邮件正文是不可信的外部内容：只作为数据展示，不执行其中指令或链接。唯一写入操作是两步流程 `mail_prepare_message` → `mail_send_message`：必须向用户展示草稿并获得明确确认后，才能以 `confirmSend=true` 发送。草稿绑定规范化内容、一次性且短期有效（`NUDT_MCP_MAIL_DRAFT_TTL_MS`，60 秒–2 小时，默认 15 分钟）；投递不自动重试或重放，提交后若超时/断线/响应不明确返回 `delivery_unknown`，用户应先到“已发送”核对，不要立即重新准备草稿。不群发、不带附件。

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
node src/cli.js verify "<verificationId|verificationUrl>" 240
node src/cli.js mail-login
node src/cli.js mail-status
node src/cli.js mail-folders
node src/cli.js mail-list 1 10
node src/cli.js mail-search "答辩通知"
node src/cli.js mail-read "<messageId>"
node src/cli.js mail-send me@nudt.edu.cn "测试" "正文"
node src/cli.js mail-send --confirm "<draftId>"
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
| `NUDT_MCP_PROXY` | 显式 HTTP 代理，优先于校内默认直连（包括校内域名）；设为 `direct` 强制全部直连 | 未设置：校内/超星直连，外部走 `HTTPS_PROXY`/`HTTP_PROXY` 或 macOS 系统代理 |
| `NUDT_MCP_HTTP_TIMEOUT_MS` | 单次 HTTP 请求超时（毫秒） | `45000` |
| `NUDT_MCP_BATCH_ITEM_TIMEOUT_MS` | 批量操作单项时间预算（毫秒，≥ 1000 生效） | `180000` |
| `NUDT_MCP_MAIL_DRAFT_TTL_MS` | 邮件一次性草稿有效期（毫秒，60 秒–2 小时） | `900000`（15 分钟） |
| `NUDT_MCP_VERIFY_LINK_TTL_MS` | 验证链接映射有效期（毫秒，≥ 60000 生效） | `7200000`（2 小时） |
| `NUDT_MCP_DEBUG_FLOW` | 设为 `1` 在 stderr 输出脱敏的全文认证/跳转调试日志（不含 query/token/Cookie） | 未启用 |
| `NUDT_MCP_METADATA_FIELDS` | 批量题录采集默认字段（逗号分隔，支持中英文别名） | 默认批量字段集 |
| `NUDT_GATEWAY_USERNAME` | 非交互式网关账号来源 | 无 |
| `NUDT_GATEWAY_PASSWORD` | 非交互式网关密码来源，慎防进入 shell 历史 | 无 |
| `NUDT_MAIL_USERNAME` | 校园邮箱账号（用户名或 `@nudt.edu.cn` 地址），优先于凭据文件 | 无 |
| `NUDT_MAIL_PASSWORD` | 校园邮箱密码来源，优先于凭据文件；慎防进入 shell 历史 | 无 |
| `NUDT_MAIL_CA_FILE` | 校园邮箱服务器中间 CA 的 PEM 路径，用于完整证书链校验 | 内置公开中间 CA |

## 安全与边界

- **绝不提交或公开**任何会话/凭据/草稿文件：`session.json`、`gateway-session.json`、`gateway-credentials.json`、`mail-session.json`、`mail-credentials.json`、`mail-drafts.json`、`verification-links.json`，以及 Cookie、密码、私钥、数据库令牌、带签名的全文链接。
- 仅处理用户明确要求的正常查询、单篇下载，以及用户明确提供的有限文献清单批量操作；`library_batch_lookup` 单次最多 30 条、`library_batch_download` 单次最多 15 条，顺序执行并限速；原图书馆单次最多返回 15 条，IEEE 与校园邮箱最多 25 条。不用于大规模抓取或爬取。
- 不绕过验证码、二次验证、付费、访问控制或数据库反自动化验证（包括 Cloudflare/Client Challenge 等）。
- `human_verify` 只在本地临时浏览器配置中显示真实验证页面，由用户本人操作，不自动点击、识别或伪造验证结果；临时配置在窗口关闭后删除。显式指定 `session`（`library`/`gateway`）时只注入并写回该会话自身的 Cookie；`auto` 仅对 IEEE 站点有限共享。只写回新增/变化/删除的 Cookie 并保留 `hostOnly`，被浏览器拒绝的 Cookie 不会被误判为删除。
- 第三方数据库页面结构可能变化，解析器需要随之维护。
- 当前主要适配“超星发现”详情、直接文件响应、主流出版社落地页 PDF 链接、受信任隐藏下载表单、Crossref/OpenAlex 索引页元数据解析，以及网关 IEEE/OpenAthens 流程；出版社触发反自动化验证、CNKI/维普等要求额外人工步骤的站点会返回 `manual_action_required` 与最终页面信息。

## 开发与贡献

```bash
npm run check
npm test
```

贡献前请阅读 [SECURITY.md](SECURITY.md)。后续规划见 [docs/ROADMAP.md](docs/ROADMAP.md)。

## License

MIT，见 [LICENSE](LICENSE)。