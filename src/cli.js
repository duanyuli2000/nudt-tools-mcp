#!/usr/bin/env node
import { authStatus, downloadLiterature, getLiteratureDetails, login, logout, searchLiterature } from './library.js';
import { serve } from './server.js';

const help = `nudt-mcp - 国防科技大学图书馆本地 MCP

用法:
  nudt-mcp serve                 启动 MCP stdio 服务（默认）
  nudt-mcp login                 打开浏览器完成统一认证并保存会话
  nudt-mcp doctor                检查当前登录状态
  nudt-mcp search <关键词>       在终端测试文献检索
  nudt-mcp details <detailPath>  在终端读取文献详情
  nudt-mcp download <detailPath> [来源] [文件名]
  nudt-mcp logout                删除本机保存的登录会话

环境变量:
  NUDT_MCP_DATA_DIR       会话目录，默认 ~/.config/nudt-mcp
  NUDT_MCP_DOWNLOAD_DIR   下载目录，默认 ~/Downloads/nudt-mcp
  NUDT_MCP_BROWSER=chrome 登录时使用系统 Chrome（日常 HTTP 请求无需浏览器）
`;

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
      console.log(JSON.stringify(await downloadLiterature({ detailPath: args[0], source: args[1], filename: args[2] }), null, 2));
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
      console.log('0.1.0');
      break;
    default:
      throw new Error(`未知命令：${command}\n\n${help}`);
  }
}

main().catch((error) => {
  console.error(`错误：${error.message}`);
  process.exitCode = 1;
});
