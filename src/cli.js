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
import { serve } from './server.js';

const help = `nudt-mcp - 国防科技大学图书馆本地 MCP

用法:
  nudt-mcp serve                 启动 MCP stdio 服务（默认）
  nudt-mcp login                 打开浏览器完成统一认证并保存会话
  nudt-mcp doctor                检查原图书馆登录状态
  nudt-mcp search <关键词>       在终端测试文献检索
  nudt-mcp details <detailPath>  在终端读取文献详情
  nudt-mcp download <detailPath> [来源] [文件名] [目录]
  nudt-mcp logout                删除本机保存的原图书馆会话

数字资源网关（日常操作均为 HTTP，不启动浏览器）:
  nudt-mcp gateway-login [账号]  交互式隐藏输入密码并保存私有凭据
  nudt-mcp gateway-status        检查网关会话和自动重新认证
  nudt-mcp gateway-resources [关键词]
  nudt-mcp gateway-open <databaseId> [serviceId] [targetUrl]
  nudt-mcp ieee-search <题名、DOI 或关键词>
  nudt-mcp ieee-download <documentId> [文件名] [目录]

环境变量:
  NUDT_MCP_DATA_DIR       会话目录，默认 ~/.config/nudt-mcp
  NUDT_MCP_DOWNLOAD_DIR   下载目录，默认 ~/Downloads/nudt-mcp
  NUDT_MCP_BROWSER=chrome 登录时使用系统 Chrome（日常 HTTP 请求无需浏览器）
  NUDT_MCP_PROXY          网关 HTTP 代理；direct 为直连，默认继承环境/macOS 系统代理
  NUDT_GATEWAY_USERNAME   可选网关账号
  NUDT_GATEWAY_PASSWORD   可选网关密码（优先使用交互式输入，避免进入 shell 历史）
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
      console.log('0.2.0');
      break;
    default:
      throw new Error(`未知命令：${command}\n\n${help}`);
  }
}

main().catch((error) => {
  console.error(`错误：${error.message}`);
  process.exitCode = 1;
});
