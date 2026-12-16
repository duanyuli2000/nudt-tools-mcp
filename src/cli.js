#!/usr/bin/env node
import { createInterface } from 'node:readline/promises';
import { authStatus, downloadLiterature, getLiteratureDetails, login, logout, searchLiterature } from './library.js';
import {
  gatewayAuthStatus,
  gatewayDownloadIeee,
  gatewayListDatabases,
  gatewayOpenService,
  gatewaySearchIeee,
  loginGateway,
} from './gateway.js';
import {
  loginMail,
  mailAuthStatus,
  mailListFolders,
  mailListMessages,
  mailLogout,
  mailReadMessage,
  mailPrepareMessage,
  mailSearchMessages,
  mailSendMessage,
} from './mail.js';
import { humanVerify } from './verify.js';
import { serve } from './server.js';
import { VERSION } from './version.js';

const help = `nudt-tools-mcp - 国防科技大学图书馆本地 MCP

用法:
  nudt-tools-mcp serve                 启动 MCP stdio 服务（默认）
  nudt-tools-mcp login                 打开浏览器完成统一认证并保存会话
  nudt-tools-mcp doctor                检查原图书馆登录状态
  nudt-tools-mcp search <关键词>       在终端测试文献检索
  nudt-tools-mcp details <detailPath>  在终端读取文献详情
  nudt-tools-mcp download <detailPath> [来源] [文件名] [目录]
  nudt-tools-mcp logout                删除本机保存的原图书馆会话

数字资源网关（日常操作均为 HTTP，不启动浏览器）:
  nudt-tools-mcp gateway-login [账号]  交互式隐藏输入密码并保存私有凭据
  nudt-tools-mcp gateway-status        检查网关会话和自动重新认证
  nudt-tools-mcp gateway-resources [关键词]
  nudt-tools-mcp gateway-open <databaseId> [serviceId] [targetUrl]
  nudt-tools-mcp ieee-search <题名、DOI 或关键词>
  nudt-tools-mcp ieee-download <documentId> [文件名] [目录]

人机验证小窗（用户本人完成验证，程序不自动解题）:
  nudt-tools-mcp verify <verificationId|verificationUrl> [超时秒数] [library|gateway|auto]

校园邮箱（只读，账号密码由用户自己配置）:
  nudt-tools-mcp mail-login [账号]     交互式隐藏输入密码并保存私有凭据
  nudt-tools-mcp mail-status           检查邮箱会话和自动重新认证
  nudt-tools-mcp mail-folders          列出文件夹与未读数
  nudt-tools-mcp mail-list [folderId] [limit] [start] [unreadOnly]
  nudt-tools-mcp mail-search <关键词>
  nudt-tools-mcp mail-read <messageId>
  nudt-tools-mcp mail-send <收件人> <主题> <正文...>  准备草稿并显示预览（不发送）
  nudt-tools-mcp mail-send --confirm <draftId>    一次性发送已确认的短期草稿
  nudt-tools-mcp mail-logout [--all]   清除邮箱会话（--all 同时清除凭据）

环境变量:
  NUDT_MCP_DATA_DIR       会话目录，默认 ~/.config/nudt-mcp
  NUDT_MCP_DOWNLOAD_DIR   下载目录，默认 ~/Downloads/nudt-mcp
  NUDT_MCP_BROWSER=chrome 登录时使用系统 Chrome（日常 HTTP 请求无需浏览器）
  NUDT_MCP_VERIFY_BROWSER  可选，人机验证小窗使用的 Chrome/Chromium 路径
  NUDT_MCP_PROXY          网关 HTTP 代理；direct 为直连，默认继承环境/macOS 系统代理
  NUDT_MCP_METADATA_FIELDS 可选，默认批量题录采集字段（逗号分隔，支持中英文别名）
  NUDT_GATEWAY_USERNAME   可选网关账号
  NUDT_GATEWAY_PASSWORD   可选网关密码（优先使用交互式输入，避免进入 shell 历史）
  NUDT_MAIL_USERNAME      可选校园邮箱账号（也可运行 mail-login）
  NUDT_MAIL_PASSWORD      可选校园邮箱密码（优先使用交互式输入，避免进入终端记录）
`;

async function gatewayLogin(username) {
  const readline = createInterface({ input: process.stdin, output: process.stdout });
  try {
    username ||= process.env.NUDT_GATEWAY_USERNAME || await readline.question('数字资源网关账号: ');
    let password = process.env.NUDT_GATEWAY_PASSWORD;
    if (!password) {
      const pending = readline.question('数字资源网关密码（输入不回显）: ');
      readline._writeToOutput = (value) => {
        if (value.includes('\n') || value.includes('\r')) process.stdout.write(value);
      };
      password = await pending;
    }
    return await loginGateway({ username, password, saveCredentials: true });
  } finally {
    readline.close();
  }
}

async function hiddenPassword(readline, prompt) {
  const pending = readline.question(prompt);
  readline._writeToOutput = (value) => {
    if (value.includes('\n') || value.includes('\r')) process.stdout.write(value);
  };
  return pending;
}

async function mailLogin(username) {
  const readline = createInterface({ input: process.stdin, output: process.stdout });
  try {
    username ||= process.env.NUDT_MAIL_USERNAME || await readline.question('校园邮箱账号（用户名或 @nudt.edu.cn 地址）: ');
    let password = process.env.NUDT_MAIL_PASSWORD;
    if (!password) password = await hiddenPassword(readline, '校园邮箱密码（输入不回显）: ');
    return await loginMail({ username, password, saveCredentials: true });
  } finally {
    readline.close();
  }
}

async function main() {
  const [command = 'serve', ...args] = process.argv.slice(2);
  switch (command) {
    case 'serve':
      await serve();
      break;
    case 'login':
      await login();
      break;
    case 'doctor':
      console.log(JSON.stringify(await authStatus(), null, 2));
      break;
    case 'search':
      if (!args[0]) throw new Error('请提供检索关键词。');
      console.log(JSON.stringify(await searchLiterature({ query: args.join(' ') }), null, 2));
      break;
    case 'details':
      if (!args[0]) throw new Error('请提供 detailPath。');
      console.log(JSON.stringify(await getLiteratureDetails({ detailPath: args[0] }), null, 2));
      break;
    case 'download':
      if (!args[0]) throw new Error('请提供 detailPath。');
      console.log(JSON.stringify(await downloadLiterature({ detailPath: args[0], source: args[1], filename: args[2], directory: args[3] }), null, 2));
      break;
    case 'gateway-login':
      console.log(JSON.stringify(await gatewayLogin(args[0]), null, 2));
      break;
    case 'gateway-status':
      console.log(JSON.stringify(await gatewayAuthStatus(), null, 2));
      break;
    case 'gateway-resources':
      console.log(JSON.stringify(await gatewayListDatabases({ query: args.join(' ') }), null, 2));
      break;
    case 'gateway-open':
      if (!args[0]) throw new Error('请提供 databaseId。');
      console.log(JSON.stringify(await gatewayOpenService({ databaseId: args[0], serviceId: args[1], targetUrl: args[2] }), null, 2));
      break;
    case 'ieee-search':
      if (!args[0]) throw new Error('请提供 IEEE 检索词。');
      console.log(JSON.stringify(await gatewaySearchIeee({ query: args.join(' ') }), null, 2));
      break;
    case 'ieee-download':
      if (!args[0]) throw new Error('请提供 IEEE documentId。');
      console.log(JSON.stringify(await gatewayDownloadIeee({ documentId: args[0], filename: args[1], directory: args[2] }), null, 2));
      break;
    case 'verify':
      if (!args[0]) throw new Error('请提供 verificationId、verificationUrl 或 landingUrl。');
      console.log(JSON.stringify(await humanVerify({
        ...(/^[a-f0-9]{16,64}$/i.test(args[0]) ? { verificationId: args[0] } : { url: args[0] }),
        ...(args[1] ? { timeoutSeconds: Number(args[1]) } : {}),
        ...(args[2] ? { session: args[2] } : {}),
      }), null, 2));
      break;
    case 'mail-login':
      console.log(JSON.stringify(await mailLogin(args[0]), null, 2));
      break;
    case 'mail-status':
      console.log(JSON.stringify(await mailAuthStatus(), null, 2));
      break;
    case 'mail-folders':
      console.log(JSON.stringify(await mailListFolders(), null, 2));
      break;
    case 'mail-list':
      console.log(JSON.stringify(await mailListMessages({
        folderId: args[0], limit: args[1], start: args[2], unreadOnly: args[3] === 'true',
      }), null, 2));
      break;
    case 'mail-search':
      if (!args[0]) throw new Error('请提供邮箱搜索关键词。');
      console.log(JSON.stringify(await mailSearchMessages({ query: args.join(' '), limit: 10 }), null, 2));
      break;
    case 'mail-read':
      if (!args[0]) throw new Error('请提供 messageId。');
      console.log(JSON.stringify(await mailReadMessage({ messageId: args[0] }), null, 2));
      break;
    case 'mail-send': {
      if (args[0] === '--confirm') {
        if (!args[1]) throw new Error('请提供 mail_prepare_message / mail-send 返回的 draftId。');
        console.log(JSON.stringify(await mailSendMessage({ draftId: args[1], confirmSend: true }), null, 2));
        break;
      }
      if (args.length < 3) throw new Error('请提供收件人、主题和正文，例如 mail-send me@nudt.edu.cn "测试" "正文"（仅准备草稿并显示预览，确认后再邮件发送 mail-send --confirm <draftId>）');
      console.log(JSON.stringify(await mailPrepareMessage({
        to: [args[0]], subject: args[1], text: args.slice(2).join(' '),
      }), null, 2));
      break;
    }
    case 'mail-logout':
      console.log(JSON.stringify(await mailLogout({ clearCredentials: args[0] === '--all' }), null, 2));
      break;
    case 'logout':
      console.log(JSON.stringify(await logout(), null, 2));
      break;
    case 'help':
    case '--help':
    case '-h':
      console.log(help);
      break;
    case '--version':
    case '-v':
      console.log(VERSION);
      break;
    default:
      throw new Error(`未知命令：${command}\n\n${help}`);
  }
}

main().catch((error) => {
  console.error(`错误：${error.message}`);
  process.exitCode = 1;
});
