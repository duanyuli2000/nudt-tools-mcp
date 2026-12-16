# Roadmap

## 当前：图书馆与数字资源网关

- [x] 本地统一认证与 Cookie 持久化
- [x] 纯 HTTP 文献检索与详情解析
- [x] 单篇全文下载与人工验证提示
- [x] stdio MCP 与命令行调试
- [x] 网关 ECDSA 签名、RSA 登录与私有凭据持久化
- [x] 数据库资源导航与访问入口
- [x] OpenAthens/SAML 纯 HTTP 回退流程
- [x] IEEE Xplore 检索与单篇 PDF 下载
- [x] 精确标题置顶与同文多记录来源聚合
- [x] 省略 `source` 自动选源（跳过文献传递，优先 PDF）与可选下载目录 `directory`
- [x] OpenAthens/SAML 回调跟随与主流出版社落地页 PDF 链接提取
- [x] `manual_action_required` 原因分类（登录/验证码/无 PDF 链接/HTTP 错误）与最终 URL、页面标题
- [x] HTTP 指数退避重试、带 host/原因码/阶段耗时的错误诊断、IEEE 零结果与 20 分钟会话缓存
- [x] `human_verify` 本地人机验证小窗：复用会话 Cookie、紧凑无地址栏窗口由用户本人完成验证、被动检测完成后自动关闭并写回新 Cookie
- [x] 超星 `goreadFCP` 失效链接分类 `source_link_invalid`、IEEE 文章页网关路线提示、`attemptedSources` 按来源名去重
- [x] 网关会话 Cookie 过期后从已保存令牌补全；数据库入口返回登录页时自动重新认证并重试
- [x] 索引/文摘页识别（Engineering Village / Web of Science / Scopus）与自动跳过纯索引来源
- [x] Crossref/OpenAlex 严格题名/DOI 元数据兜底：开放获取 PDF、出版社论文页、图书馆 `/go?url=` OpenAthens 路由与安全 URL 校验
- [x] 受信任隐藏下载表单自动提交（如 IOS Press `POST /Download/Pdf`）及 Anubis/PMC Proof-of-Work 验证页识别
- [x] 规范化题录采集字段（DOI/ISSN/ISBN/分类号/卷期页码/WOS/EI 等中英文别名）与 `NUDT_MCP_METADATA_FIELDS` 配置
- [x] 有限清单批量题录查询 `library_batch_lookup`（最多 30 条）与批量下载 `library_batch_download`（最多 15 条）
- [ ] 更多数据库下载流程的脱敏测试样例（含出版社反自动化验证页面）
- [ ] 网站结构变化时的回归 fixtures

## 当前：校园邮箱（有限功能）

学校邮箱为 Coremail XT5，官方 IMAP/SMTP 端口未开放；使用学校 Web 客户端本身的 HTTP 接口，账号密码由每位用户自己配置：

- [x] `user:passKey` SM2 密码加密登录与私有凭据持久化（默认 `0600`）；登录表单在页面的 JS 模板串里，认证 sid 来自登录响应
- [x] 补齐公开中间 CA 完成 TLS 证书链校验（`NUDT_MAIL_CA_FILE` 可覆盖），不关闭校验
- [x] 会话失效后 HTTP 自动重新认证；遇验证码/二次验证时提示人工完成，不绕过
- [x] `mail_auth_status` / `mail_list_folders`：文件夹与未读数
- [x] `mail_list_messages` / `mail_search`：列表、搜索，单次最多 25 条
- [x] `mail_read_message`：单封正文（只读，不改已读状态）与附件清单
- [x] `mail_send_message`：先返回草稿，由用户确认收件人、主题、正文和附件后再带 `confirmSend=true` 发送；最多 10 个收件人、纯文本、无附件、保存到已发送
- [ ] 附件下载（需明确单篇、目录边界和人工验证提示）
- [ ] 草稿创建（保存草稿而不发送）
- [ ] 邮件提醒应优先使用系统或 MCP 客户端的调度能力，避免常驻收集邮件内容
- [ ] 若学校日后提供官方 IMAP/SMTP、OAuth 或应用专用密码，优先切换到授权机制

邮件正文按不可信外部内容处理，只展示不执行；不实现自动代发、群发或绕过用户确认的发送。
