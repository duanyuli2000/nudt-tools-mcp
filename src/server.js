import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { authStatus, downloadLiterature, getLiteratureDetails, searchLiterature } from './library.js';
import {
  gatewayAuthStatus,
  gatewayDownloadIeee,
  gatewayListDatabases,
  gatewayOpenService,
  gatewaySearchIeee,
} from './gateway.js';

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
    version: '0.2.0',
  }, {
    instructions: '使用国防科技大学图书馆当前用户自己的登录会话检索文献、读取详情和下载单篇全文。不得批量抓取；遇到验证码或数据库人工验证时，提示用户按页面完成，不要绕过。若原图书馆全文来源不可用，可在用户明确要求该篇全文后，通过数字资源网关按题名或 DOI 检索 IEEE；必须核对为同一文献后再下载，不得用相似文献替代。',
  });

  server.registerTool('library_auth_status', {
    title: '检查图书馆登录状态',
    description: '检查本机保存的国防科技大学图书馆会话是否仍然有效，不返回 Cookie 或账号信息。',
    inputSchema: {},
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
  }, () => handle(authStatus));

  server.registerTool('library_search', {
    title: '检索图书馆文献',
    description: '通过国防科技大学图书馆的超星发现检索期刊、图书、学位论文、会议论文等，返回题录、摘要和全文来源。精确题名匹配会优先置顶，同一文献的多条记录会合并全文来源。仅用于正常交互式查询，不用于批量抓取。',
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
    description: '从文献详情页指定的全文来源下载一篇文献到本机下载目录。省略 source 时自动依次尝试可用全文来源（优先直接 PDF，跳过文献传递）；会跟随 OpenAthens/SAML 机构认证流程和出版社 PDF 链接，但不绕过登录、验证码、付费或数据库限制。保存已有文件时会自动使用新文件名。',
    inputSchema: {
      detailPath: z.string().describe('检索结果中的 detailPath，例如 /detail_...'),
      source: z.string().min(1).max(40).optional().describe('可选全文来源，建议传入 library_get_details 返回的 availableSources 中的精确名称；省略或传 PDF 时自动选择可用来源'),
      filename: z.string().min(1).max(160).optional().describe('可选文件名，不允许包含目录；默认使用网站建议的文件名'),
      directory: z.string().min(1).max(500).optional().describe('可选下载目录；支持绝对路径、~ 或相对默认下载目录的子目录'),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  }, ({ detailPath, source, filename, directory }) => handle(() => downloadLiterature({ detailPath, source, filename, directory })));

  server.registerTool('gateway_auth_status', {
    title: '检查数字资源网关登录状态',
    description: '通过纯 HTTP 检查数字资源网关会话；令牌失效时可用本机私有凭据重新认证。不返回账号、密码、Cookie 或令牌。',
    inputSchema: {},
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
  }, () => handle(gatewayAuthStatus));

  server.registerTool('gateway_list_databases', {
    title: '检索数字资源数据库',
    description: '列出或搜索数字资源网关中的数据库及访问服务，例如 IEEE、CNKI、万方。使用 HTTP API，不启动浏览器。',
    inputSchema: {
      query: z.string().max(200).optional().default('').describe('数据库名称或简介关键词，留空列出资源'),
      limit: z.number().int().min(1).max(100).optional().default(50).describe('返回数据库数量，最多 100'),
    },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
  }, ({ query, limit }) => handle(() => gatewayListDatabases({ query, limit })));

  server.registerTool('gateway_open_service', {
    title: '验证数据库访问入口',
    description: '通过网关的 HTTP 回退流程访问指定数据库入口，保存必要的会话 Cookie，并返回去除查询参数的最终地址。targetUrl 必须与入口属于同一主机。',
    inputSchema: {
      databaseId: z.string().regex(/^\d+$/).describe('gateway_list_databases 返回的数据库 ID，例如 IEL 为 9959'),
      serviceId: z.string().regex(/^\d+$/).optional().describe('可选访问服务 ID，默认使用第一个服务'),
      targetUrl: z.string().max(2048).optional().describe('可选同主机目标地址，例如一篇 IEEE 文献页'),
    },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
  }, ({ databaseId, serviceId, targetUrl }) => handle(() => gatewayOpenService({ databaseId, serviceId, targetUrl })));

  server.registerTool('gateway_search_ieee', {
    title: '检索 IEEE Xplore',
    description: '通过学校数字资源网关认证后检索 IEEE Xplore，返回 articleNumber、题名、作者、摘要和 DOI。零结果会正常返回 total=0；认证会话会在有效期内缓存。原图书馆无全文时，可用题名或 DOI 查找同一文献。',
    inputSchema: {
      query: z.string().min(1).max(300).describe('论文题名、DOI、作者或关键词'),
      limit: z.number().int().min(1).max(25).optional().default(10).describe('返回条数，最多 25 条'),
    },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
  }, ({ query, limit }) => handle(() => gatewaySearchIeee({ query, limit })));

  server.registerTool('gateway_download_ieee', {
    title: '下载单篇 IEEE 全文',
    description: '下载用户明确指定且已核对题名或 DOI 的单篇 IEEE PDF。只支持 gateway_search_ieee 返回的数字 documentId；不绕过验证码、登录或订购权限。',
    inputSchema: {
      documentId: z.string().regex(/^\d{4,12}$/).describe('IEEE 检索结果中的数字 documentId/articleNumber'),
      filename: z.string().min(1).max(160).optional().describe('可选文件名，不允许包含目录'),
      directory: z.string().min(1).max(500).optional().describe('可选下载目录；支持绝对路径、~ 或相对默认下载目录的子目录'),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  }, ({ documentId, filename, directory }) => handle(() => gatewayDownloadIeee({ documentId, filename, directory })));

  return server;
}

export async function serve() {
  const server = createNudtServer();
  await server.connect(new StdioServerTransport());
  console.error('nudt-mcp 已通过 stdio 启动。');
}
