import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { authStatus, downloadLiterature, getLiteratureDetails, searchLiterature } from './library.js';

function success(data) {
  return {
    content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
    structuredContent: data,
  };
}

function safeMessage(error) {
  return String(error?.message || error).replace(/https?:\/\/[^\s)"']+/g, (value) => {
    try {
      const url = new URL(value);
      return `${url.origin}${url.pathname}`;
    } catch {
      return '[URL]';
    }
  });
}

async function handle(operation) {
  try {
    return success(await operation());
  } catch (error) {
    return {
      isError: true,
      content: [{ type: 'text', text: safeMessage(error) }],
    };
  }
}

export function createNudtServer() {
  const server = new McpServer({
    name: 'nudt-mcp',
    version: '0.1.0',
  }, {
    instructions: '使用国防科技大学图书馆当前用户自己的登录会话检索文献、读取详情和下载单篇全文。不得批量抓取；遇到验证码或数据库人工验证时，提示用户按页面完成，不要绕过。',
  });

  server.registerTool('library_auth_status', {
    title: '检查图书馆登录状态',
    description: '检查本机保存的国防科技大学图书馆会话是否仍然有效，不返回 Cookie 或账号信息。',
    inputSchema: {},
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
  }, () => handle(authStatus));

  server.registerTool('library_search', {
    title: '检索图书馆文献',
    description: '通过国防科技大学图书馆的超星发现检索期刊、图书、学位论文、会议论文等，返回题录、摘要和全文来源。仅用于正常交互式查询，不用于批量抓取。',
    inputSchema: {
      query: z.string().min(1).max(300).describe('关键词、题名、作者或发现系统检索式'),
      limit: z.number().int().min(1).max(15).optional().default(10).describe('返回条数，最多 15 条'),
    },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
  }, ({ query, limit }) => handle(() => searchLiterature({ query, limit })));

  server.registerTool('library_get_details', {
    title: '读取文献详情',
    description: '根据 library_search 返回的 detailPath 获取完整摘要、作者、出处、基金、收录信息和全文入口。',
    inputSchema: {
      detailPath: z.string().describe('检索结果中的 detailPath，例如 /detail_...'),
    },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
  }, ({ detailPath }) => handle(() => getLiteratureDetails({ detailPath })));

  server.registerTool('library_download', {
    title: '下载单篇文献全文',
    description: '从文献详情页指定的全文来源下载一篇文献到本机下载目录。仅限用户明确要求的单篇下载；不绕过登录、验证码、付费或数据库限制。保存已有文件时会自动使用新文件名。',
    inputSchema: {
      detailPath: z.string().describe('检索结果中的 detailPath，例如 /detail_...'),
      source: z.string().min(1).max(40).optional().default('PDF').describe('全文来源，优先 PDF，也可使用详情中列出的 CNKI、维普等'),
      filename: z.string().min(1).max(160).optional().describe('可选文件名，不允许包含目录；默认使用网站建议的文件名'),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  }, ({ detailPath, source, filename }) => handle(() => downloadLiterature({ detailPath, source, filename })));

  return server;
}

export async function serve() {
  const server = createNudtServer();
  await server.connect(new StdioServerTransport());
  console.error('nudt-mcp 已通过 stdio 启动。');
}
