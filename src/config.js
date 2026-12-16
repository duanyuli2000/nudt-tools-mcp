import { homedir } from 'node:os';
import { join } from 'node:path';

export const LIBRARY_HOME = 'https://library.nudt.edu.cn/';
export const DISCOVERY_ORIGIN = 'https://fx.gfkd.chaoxing.com';
export const GATEWAY_ORIGIN = 'https://libyc.nudt.edu.cn';

export function dataDirectory() {
  return process.env.NUDT_MCP_DATA_DIR || join(homedir(), '.config', 'nudt-mcp');
}

export function sessionFile() {
  return join(dataDirectory(), 'session.json');
}

export function downloadDirectory() {
  return process.env.NUDT_MCP_DOWNLOAD_DIR || join(homedir(), 'Downloads', 'nudt-mcp');
}
