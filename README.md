<img src="assets/icon.svg" width="64" height="64" alt="">

# nudt-mcp

面向国防科技大学图书馆的本地 MCP：使用**每位用户自己的账号与权限**检索文献、读取完整题录，并下载明确指定的单篇全文。

> 非学校官方项目。请遵守学校、图书馆及各数据库的使用规则与论文版权要求，不要批量抓取或共享账号、Cookie、全文。

## 特性

- `library_auth_status`：通过 HTTP 请求检查会话是否有效。
- `library_search`：检索期刊、图书、学位论文、会议论文等，返回结构化题录。
- `library_get_details`：读取完整摘要、作者、出处、基金、收录信息和全文来源。
- `library_download`：跟随全文站点的正常 HTTP 重定向，下载一篇文献；不会覆盖已有文件。
- **检索、详情、下载均不启动浏览器。** 浏览器只用于首次统一认证，或会话失效后的重新登录。
- 会话保存在仓库外，权限为 `0600`；MCP 不读取、不保存统一认证密码。

## 环境要求

- Node.js 20 或更高版本。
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
```

下载默认保存到 `~/Downloads/nudt-mcp`。如果全文站点返回登录、验证码或其他人工页面，工具会返回 `manual_action_required` 和 `landingUrl`，不会绕过验证。

## 命令行调试

```bash
npm run doctor
node src/cli.js search "retrieval augmented generation"
node src/cli.js details "/detail_..."
node src/cli.js download "/detail_..." PDF paper.pdf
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

## 安全与边界

- 不要提交、发送或公开 `session.json`、Cookie、带签名的全文链接。
- 仅处理用户明确要求的正常查询和单篇下载；项目有意限制单次检索最多返回 15 条，不提供批量采集工具。
- 不绕过验证码、付费、访问控制或数据库反自动化验证。
- 第三方数据库页面结构可能变化，解析器需要随之维护。
- 当前主要适配“超星发现”详情与直接文件响应；CNKI、维普等站点若要求额外人工步骤，会返回原文页面。

## 开发

```bash
npm run check
npm test
```

贡献前请阅读 [SECURITY.md](SECURITY.md)。后续规划见 [docs/ROADMAP.md](docs/ROADMAP.md)。

## License

MIT，见 [LICENSE](LICENSE)。
