# NUDT Tools MCP

**English** | [简体中文](README.zh-CN.md)

[![Node.js](https://img.shields.io/badge/node-%E2%89%A520.18.1-brightgreen.svg)](https://nodejs.org)
[![License](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![MCP](https://img.shields.io/badge/MCP-local%20stdio-6b5bd6.svg)](https://modelcontextprotocol.io)

A local MCP server for the National University of Defense Technology (NUDT) Library. It uses **each user's own account and permissions** to search literature, retrieve complete bibliographic metadata, and download explicitly requested single full-text articles. Optional integrations include the digital resource gateway, campus mail, and a local human-verification window.

> [!IMPORTANT]
> **Not an official university project.** Please follow the terms of the university, library, and databases, as well as copyright requirements. Do not share accounts, cookies, or full-text files, and do not use this project for large-scale scraping or crawling.

## Features

- **Literature search & metadata**: search journals, books, theses, conference papers, and more. Exact title matches are ranked first, duplicate records for the same paper are merged by normalized title, and full-text sources are combined. Retrieve abstracts, authors, sources, funding, indexing information, and normalized `metadata`.
- **Full-text downloads**: follow normal HTTP redirects, publisher PDF links, and trusted hidden download forms. Literature-delivery and index-only sources are skipped automatically. When a source lands on an index page or a dead link, the server can use DOI/title matching via Crossref/OpenAlex to locate the same paper on a publisher page or open-access PDF.
- **Bounded batch processing**: for finite user-provided lists, provides hard-capped, sequential, rate-limited batch metadata lookup and batch download with backoff retries, immediate stop on session expiry, and per-item statuses.
- **Digital resource gateway**: check or automatically re-authenticate the gateway session, list databases, follow OpenAthens/SAML flows, and search/download IEEE Xplore papers.
- **Human-verification window**: when a CAPTCHA or anti-automation challenge appears, returns `verification_required`. The user completes verification in person inside a compact local window; the program never solves or bypasses it.
- **Campus mail (optional)**: list folders and messages, search, and read message bodies. Sending requires showing a draft first and explicit user confirmation.
- **Privacy first**: sessions and credentials stay outside the repository (mode `0600`), and unified-authentication passwords are never read or stored.

## Requirements

- Node.js `>= 20.18.1`
- Network access to the NUDT Library, campus mail, and relevant databases
- Your own legitimate library access and campus mail account
- A local desktop with Chrome/Chromium is required only for `human_verify` and initial/re-login flows

## Quick Start

```bash
git clone https://github.com/duanyuli2000/nudt-tools-mcp.git
cd nudt-tools-mcp
npm install
npx playwright install chromium
npm run login
npm run doctor
```

`npm run login` opens a browser once:

1. Complete the university unified authentication in the page. **Never paste your password into a chat or terminal.**
2. Once you see the library home page, return to the terminal and press Enter.
3. The tool initializes the discovery session, saves cookies, and closes the browser.

If Chrome is already installed, you can skip the Playwright Chromium download:

```bash
NUDT_MCP_BROWSER=chrome npm run login
npm run doctor
```

The session is stored at `~/.config/nudt-mcp/session.json` with mode `0600`. Each normal HTTP operation writes back refreshed cookies, but **cookies are not guaranteed to last forever**: after unified authentication or server-side session expiry, run `npm run login` again. Library session TTL may be short, and long batch jobs can expire mid-run. Batch tools detect an invalid session, return `auth_error`, and stop remaining items; after re-logging in, resume from the failed items.

## Configure Your MCP Client

Example local configuration (replace the path with the actual absolute path):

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

Or with the Claude Code CLI:

```bash
claude mcp add nudt-tools-mcp -- node /absolute/path/to/nudt-mcp/src/cli.js serve
```

If you prefer not to store a mail credentials file locally, provide them through client `env` (note that the client configuration file will itself contain the password):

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

Restart or refresh your MCP client after changing configuration. **After updating the code, restart/reload the MCP server process** so the new version is loaded. Long-running clients may cache old tool schemas and miss new tools or parameters.

## MCP Tools

### Library

| Tool | Description |
| --- | --- |
| `library_auth_status` | Check whether the library session is valid via an HTTP request. |
| `library_search` | Search literature and return structured records; exact title matches rank first, duplicate records are merged, and full-text sources are combined. |
| `library_get_details` | Read full metadata, abstract, funding, indexing info, full-text sources, and `metadata`. Use `fields` to select metadata fields (supports English names and Chinese aliases for DOI, ISSN, ISBN, classification, journal/conference, volume/issue/pages, keywords, abstract, WOS/EI accession numbers, etc.). |
| `library_download` | Download one explicitly specified paper. Supports `source`, `filename`, and `directory`; never overwrites an existing file. |
| `library_batch_lookup` | Batch metadata lookup for a finite user-provided list (**up to 30 items per call**, sequential with rate limiting). Returns per-item `status`, `detailPath`, `metadata`, and candidate lists when there is no exact match. |
| `library_batch_download` | Sequentially download full text for a finite list (**up to 15 items per call**, by `detailPath` or title/DOI). Returns per-item `downloaded`, `manual_action_required`, `source_unavailable`, `not_found`, `error`, or `auth_error`. |
| `human_verify` | Open the local human-verification window; after the user finishes verification, merge new cookies back into the session. |

**Search, detail, and download operations do not launch a browser.** A browser is used only for initial unified authentication, re-login after session expiry, or a human-verification window requested by the user.

### Digital Resource Gateway

| Tool | Description |
| --- | --- |
| `gateway_auth_status` | Check the gateway session; supports automatic HTTP re-authentication with locally stored private credentials when the token expires. |
| `gateway_list_databases` | List or search digital resource databases and their access services. |
| `gateway_open_service` | Establish a database session through the gateway's official HTTP fallback, OpenAthens, and SAML flows. Follows trusted publisher SAML forms to the target page; if the publisher still returns a challenge page, reports it faithfully without bypassing. |
| `gateway_search_ieee` | Search IEEE Xplore via the gateway; a legitimate zero-result response returns `total=0, results=[]`. |
| `gateway_download_ieee` | Download a single IEEE PDF by a verified `documentId`. |

Gateway operations do not launch a browser. On macOS the system proxy is detected automatically; on other platforms use standard proxy environment variables.

### Campus Mail

| Tool | Description |
| --- | --- |
| `mail_auth_status` | Check the campus mail session. |
| `mail_list_folders` | List mail folders and unread counts. |
| `mail_list_messages` | List messages (up to 25 per call; does not mark messages as read). |
| `mail_search` | Search mail. |
| `mail_read_message` | Read one message body. |
| `mail_send_message` | Returns a draft by default; after showing recipients, subject, and body and receiving explicit confirmation, set `confirmSend=true` to send a single message. |

## Usage Examples

After configuring or refreshing the MCP client, try prompts such as:

```text
Use nudt-tools-mcp to search for "retrieval augmented generation" and return metadata for 5 papers.
Read the full abstract and full-text sources of the first result.
Download the paper with a PDF source as survey.pdf.
If the library has no PDF for this paper, look it up by DOI on IEEE and download the same paper.
Show my campus mail folders and unread counts.
List the subjects and senders of the 10 most recent inbox messages, and read one of them.
Search my campus mail for "thesis defense notice".
Show me a draft first, then send an email with subject "self test" to my campus mailbox after I confirm.
```

Batch processing for your own finite reading list:

```text
Use nudt-tools-mcp to collect metadata for these 10 papers, including title, authors, source, DOI, ISSN, classification, WOS number, and EI number: ...
Then use library_batch_download to download available full texts into the batch-1 directory.
```

`library_batch_lookup` accepts either canonical English field names or Chinese aliases in `fields`, e.g. `["title","authors","doi","issn","classification","wos","ei"]` or `["题名","作者","DOI","ISSN","分类号","WOS号","EI号"]`. You can also set the default field set with `NUDT_MCP_METADATA_FIELDS`.

> **Note**: The discovery detail page usually does not provide WOS or EI accession numbers, so these fields return `null` when absent from the detail page. Numbers from an external list are preserved in each result's `input` for merging back into your spreadsheet. Searching directly by accession number is not supported; locate the paper by title/DOI first, then collect the remaining fields.

When the library does not provide full text, first search by title or DOI with `gateway_search_ieee`, then call `gateway_download_ieee`. **Always verify it is the same paper; never substitute a similar title.** IEEE downloads use your own database permissions and return `manual_action_required` if human verification is required or the full text is not subscribed.

Downloads are saved to `~/Downloads/nudt-mcp` by default. You can pass `directory` to `library_download` / `gateway_download_ieee` (absolute path, `~`, or a subdirectory relative to the default download directory).

## Download Behavior and Troubleshooting

### Automatic Source Selection & Metadata Fallback

- **Automatic source selection**: When `source` is omitted (or set to `PDF`/`auto`), `library_download` skips "document delivery" and index-only/abstract sources such as `EI`, `CPCI`, `WOS`, and `Scopus`, preferring direct PDF and publisher sources. If the current record has no usable source, it searches by title and merges full-text sources from duplicate records. When `source` is specified explicitly, it matches against `availableSources` from `library_get_details`.
- **Index-page / dead-link fallback**: If a source lands on an Engineering Village, Web of Science, or similar index page (`indexDatabase` + `pdf_link_not_found`), or a source link is dead (e.g. `goreadFCP`), only document delivery is available, or direct sources fail, automatic mode queries Crossref and OpenAlex and strictly matches the same work by DOI or normalized title (scored with year/document type) to locate:
  - an open-access PDF (e.g. NeurIPS proceedings, PubMed Central, publisher OA PDF);
  - a publisher landing page (e.g. AAAI OJS, IOS Press, Springer, ACM), using the library `/go?url=` OpenAthens/SAML institutional route when needed;
  - a trusted hidden download form on a publisher page (e.g. IOS Press `POST /Download/Pdf`; only trusted domains, hidden fields only, no sensitive inputs, and actions containing download/pdf).
- **Metadata-fallback result**: successful results include `resolvedBy: "metadata-fallback"`, `doi`, and `paperPageUrl`. If a publisher/OA site triggers human verification or a proof-of-work challenge (such as AAAI Anubis, PMC PoW, or Cloudflare/Client Challenge), the result has `reason: "verification_required"`, `verificationUrl`, and `paperPageUrl`, which can be passed to `human_verify`. The resolver rejects private/local addresses and non-HTTP(S) links and strictly checks titles to avoid substituting similar papers.
- **Publisher landing pages**: After authentication redirects reach ScienceDirect, Springer, ACM, Wiley, and similar publisher pages, the server tries PDF targets from `citation_pdf_url`, `/pdfft`, `/content/pdf/`, `/doi/pdf/`, page buttons, and inline scripts. Login, CAPTCHA, and subscription restrictions are still respected. If an IEEE open-access link points to `xplorestaging.ieee.org`, it is converted to the IEEE article page and routed through the gateway first.

### `manual_action_required` Reasons

| `reason` | Meaning |
| --- | --- |
| `login_required` | Login or institutional authentication is required. |
| `verification_required` | CAPTCHA, Cloudflare/Client Challenge, or human verification is required; includes `verificationUrl` and `verificationTool: "human_verify"`. |
| `pdf_link_not_found` | Reached the landing page but found no automatically followable PDF link; includes `indexDatabase` for index pages and suggests `gateway_search_ieee` / `gateway_download_ieee` for IEEE Xplore article pages. |
| `source_link_invalid` | A Chaoxing full-text intermediate page (e.g. `goreadFCP.jsp`) reports that the link does not exist; the source may be dead or not subscribed. |
| `http_error` | The publisher returned an HTTP error. |
| `not_pdf` | The response was not a PDF. |
| `callback_unresolved` | An authentication callback page lacks information that can be followed automatically. |

Results usually include `reason`, final `landingUrl`, and `pageTitle`; multi-source attempts also include `attemptedSources`, deduplicated by source name.

### Proxy and Timeout Troubleshooting

- Campus library/gateway and Chaoxing hosts connect directly by default; external databases use `HTTPS_PROXY`/`HTTP_PROXY` or the macOS system proxy.
- If external publisher redirects fail intermittently, set `NUDT_MCP_PROXY=http://127.0.0.1:7897` to specify a proxy, or `NUDT_MCP_PROXY=direct` to force direct connections for diagnosis.
- Network glitches are retried with exponential backoff (up to 5 attempts by default). Errors include the failing `host`, reason code (e.g. `ECONNRESET`/`TIMEOUT`), stage duration, and a hint when retrying is safe.
- Use `NUDT_MCP_HTTP_TIMEOUT_MS` to adjust per-request HTTP timeout (default `45000` ms). `NUDT_MCP_DEBUG_FLOW=1` prints sanitized redirect-stage logs (origin + pathname only; no query/token/cookies).
- `landingUrl` may contain a temporary token (pages set about 2 hours; server settings may differ). Re-call `library_download` / `gateway_download_ieee` to refresh an expired link and never share tokenized links publicly.

## Digital Resource Gateway & IEEE

If you use `https://libyc.nudt.edu.cn/next/resource/databases/navigation`, configure the digital resource gateway separately:

```bash
node src/cli.js gateway-login
node src/cli.js gateway-status
node src/cli.js gateway-resources IEEE
```

`gateway-login` uses pure HTTP login without opening a browser; the password input is hidden in the terminal. Private files live at:

```text
~/.config/nudt-mcp/gateway-session.json       # token, cookies, ECDSA P-256 signing private key
~/.config/nudt-mcp/gateway-credentials.json   # account password for automatic re-login when token expires
```

Both files use mode `0600`. **The gateway credentials file contains a plaintext password**; use it only on your own trusted computer and never submit, upload, or paste it into chat. If you do not want persistent automatic login, do not configure this feature; delete both files to remove local gateway credentials. Gateway tokens usually expire after a few hours; continued availability depends on automatic re-authentication with stored credentials. Expired cookies are refreshed using a valid token; when the API reports token expiry or a database entry returns a login page, the server automatically re-authenticates once and retries.

`gateway_open_service` follows OpenAthens/SAML hidden forms for trusted publishers (Springer, ScienceDirect, ACM, Wiley, etc.). If the publisher still shows Cloudflare/Client Challenge or CAPTCHA, its page information (`title`, `finalUrl`, etc.) is returned as-is and verification is **not bypassed**.

## Human-Verification Window (`human_verify`)

Some publishers (ScienceDirect, Springer, ACM, etc.) or IEEE may trigger Cloudflare/Client Challenge, CAPTCHA, or other anti-automation checks on full-text pages. In that case `library_download` / `gateway_download_ieee` returns `manual_action_required`, `reason: "verification_required"`, along with `verificationUrl` and `verificationTool: "human_verify"`.

Ask the AI to call `human_verify` (`url` = `verificationUrl` or `landingUrl`), or run:

```bash
node src/cli.js verify "<verificationUrl>" 240
```

How it works:

- Opens a compact, address-bar-free Chrome/Chromium window (about 560×760) with a temporary browser profile and the saved session cookies; the temporary profile is deleted when the window closes.
- Because cross-site CAPTCHAs cannot be cropped into a standalone iframe without weakening security, the window displays the real verification page itself (most Cloudflare/Client Challenge pages contain only the challenge block) without browser chrome.
- **Only the user completes clicks, sliders, or CAPTCHA input.** The program never auto-clicks, solves, injects scripts, or fakes results; it only observes passively whether the page has left the challenge.
- After leaving the challenge and remaining stable for about 2 seconds, the window closes automatically, merges new cookies (only trusted literature/auth domains) back into `session.json` and/or `gateway-session.json`, and syncs the browser User-Agent. Re-run `library_download` / `gateway_download_ieee` to reuse them.
- Closing early or timing out (default 240 seconds; configurable via `timeoutSeconds`) returns `cancelled` / `timeout` and writes back captured cookies when possible; you can call `human_verify` again.
- Only trusted literature/auth hosts are accepted (e.g. `ieeexplore.ieee.org`, `sciencedirect.com`, `springer.com`, `nudt.edu.cn`, `chaoxing.com`); arbitrary URLs are rejected. `session` can be `auto`, `library`, or `gateway`; `auto` writes back to both library and gateway sessions for IEEE sites.
- Requires a local graphical desktop and Chrome/Chromium. The server searches for system Chrome, Chromium, Edge, Brave, or Playwright browsers; set `NUDT_MCP_VERIFY_BROWSER` to override the executable path.
- Cookies from verification may still be rejected by publisher bot protection or Node's TLS fingerprint. If retries still return `verification_required`, try the gateway route or download in a normal browser as prompted. The tool never bypasses verification.

## Campus Mail (Optional)

Campus mail runs on Coremail XT5 with official IMAP/SMTP ports closed, so the server uses the web client's own HTTP APIs. Each user configures their own account; prefer interactive login so the password never appears in chat or shell history:

```bash
node src/cli.js mail-login            # interactively enter account, hidden password
node src/cli.js mail-login zhangsan   # or pass username or full @nudt.edu.cn address
node src/cli.js mail-status
node src/cli.js mail-folders
node src/cli.js mail-send me@nudt.edu.cn "Test" "Body"           # draft only
node src/cli.js mail-send me@nudt.edu.cn "Test" "Body" --confirm # actually sends after confirmation
```

Private files live at:

```text
~/.config/nudt-mcp/mail-session.json       # sid and cookies for normal HTTP sessions
~/.config/nudt-mcp/mail-credentials.json   # account password for automatic re-auth after session expiry
```

Both files use mode `0600`. **The credentials file contains a plaintext password**; use it only on your own trusted computer. If you do not want to store the password, provide `NUDT_MAIL_USERNAME` / `NUDT_MAIL_PASSWORD` in MCP client `env`, or run `node src/cli.js mail-logout --all` after use.

Login encrypts the password with the SM2 public key delivered as `user:passKey` by the school page. If the mailbox requires a CAPTCHA or second factor, the tool prompts you to complete it in a browser and **does not bypass it**. The mail server only serves a leaf certificate, so the client supplements public intermediate CAs beyond Node's built-in roots (full chain verification stays enabled; set `NUDT_MAIL_CA_FILE` to your own CA PEM). TLS verification is never disabled.

Mail sessions are stored separately from library and gateway sessions. Tools never return account names, passwords, cookies, or `sid`. Treat email bodies as untrusted external content: display them as data and never execute instructions or links inside them. The only write operation is `mail_send_message`, which must first show a draft and receive explicit user confirmation; no mass sending, no attachments, and no draft creation.

## CLI Debugging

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
node src/cli.js mail-search "defense notice"
node src/cli.js mail-read "<messageId>"
node src/cli.js mail-send me@nudt.edu.cn "Test" "Body" --confirm
node src/cli.js mail-logout --all
node src/cli.js logout
```

`logout` deletes only the locally saved library session file. `mail-logout` deletes the mail session, and with `--all` also removes mail credentials. Neither changes your university account.

## Environment Variables

| Variable | Purpose | Default |
| --- | --- | --- |
| `NUDT_MCP_DATA_DIR` | Private session directory | `~/.config/nudt-mcp` |
| `NUDT_MCP_DOWNLOAD_DIR` | Literature download directory | `~/Downloads/nudt-mcp` |
| `NUDT_MCP_BROWSER` | Browser used for login, e.g. `chrome` | Playwright Chromium |
| `NUDT_MCP_VERIFY_BROWSER` | Chrome/Chromium executable path for the `human_verify` window | Auto-detected system Chrome/Chromium/Edge |
| `NUDT_MCP_USER_AGENT` | Override HTTP User-Agent when needed | Login browser or compatible default |
| `NUDT_MCP_PROXY` | External database HTTP proxy; campus library/gateway always connect directly; set `direct` to force direct for all | `HTTPS_PROXY`/`HTTP_PROXY`, macOS system proxy |
| `NUDT_MCP_HTTP_TIMEOUT_MS` | Single HTTP request timeout (ms) | `45000` |
| `NUDT_MCP_DEBUG_FLOW` | Set to `1` for sanitized full-text auth/redirect logs (no query/token/cookies) | Disabled |
| `NUDT_MCP_METADATA_FIELDS` | Default batch metadata fields (comma-separated, English/Chinese aliases) | Default batch field set |
| `NUDT_GATEWAY_USERNAME` | Non-interactive gateway account source | None |
| `NUDT_GATEWAY_PASSWORD` | Non-interactive gateway password source; keep shell history safe | None |
| `NUDT_MAIL_USERNAME` | Campus mail account (username or `@nudt.edu.cn` address), takes precedence over credentials file | None |
| `NUDT_MAIL_PASSWORD` | Campus mail password source, takes precedence over credentials file; keep shell history safe | None |
| `NUDT_MAIL_CA_FILE` | Path to a PEM for campus mail intermediate CAs; used for full chain verification | Built-in public intermediate CA |

## Security & Scope

- **Never commit or publish** any session/credential files: `session.json`, `gateway-session.json`, `gateway-credentials.json`, `mail-session.json`, `mail-credentials.json`, or any cookies, passwords, private keys, database tokens, or signed full-text links.
- Handle only normal queries, single-paper downloads, and bounded batch operations explicitly requested for a finite user-provided list. `library_batch_lookup` handles at most 30 items per call and `library_batch_download` at most 15 items per call, executed sequentially with rate limiting. The library returns at most 15 results per search; IEEE and campus mail return at most 25. Do not use for large-scale scraping or crawling.
- Do not bypass CAPTCHAs, second factors, paywalls, access controls, or database anti-automation checks (including Cloudflare/Client Challenge).
- `human_verify` shows the real verification page only in a temporary local browser profile and is completed by the user. It never auto-clicks, solves, or fakes verification; the temporary profile is deleted on close, and new cookies are merged back only for trusted domains.
- Third-party database page structures may change, and parsers need ongoing maintenance.
- Current coverage focuses on Chaoxing Discovery details, direct file responses, publisher landing-page PDF links, trusted hidden download forms, Crossref/OpenAlex metadata fallback for index pages, and gateway IEEE/OpenAthens flows. Sites requiring extra manual steps (publisher anti-automation challenges, CNKI/VIP, etc.) return `manual_action_required` with the final page information.

## Development & Contributing

```bash
npm run check
npm test
```

Read [SECURITY.md](SECURITY.md) before contributing. See [docs/ROADMAP.md](docs/ROADMAP.md) for planned work.

## License

MIT. See [LICENSE](LICENSE).