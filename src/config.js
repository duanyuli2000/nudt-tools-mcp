import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';

export const LIBRARY_HOME = 'https://library.nudt.edu.cn/';
export const DISCOVERY_ORIGIN = 'https://fx.gfkd.chaoxing.com';
export const GATEWAY_ORIGIN = 'https://libyc.nudt.edu.cn';
export const MAIL_ORIGIN = 'https://mail.nudt.edu.cn';

export function dataDirectory() {
  return process.env.NUDT_MCP_DATA_DIR || join(homedir(), '.config', 'nudt-mcp');
}

export function sessionFile() {
  return join(dataDirectory(), 'session.json');
}

export function downloadDirectory(custom) {
  const base = process.env.NUDT_MCP_DOWNLOAD_DIR || join(homedir(), 'Downloads', 'nudt-mcp');
  if (!custom || !String(custom).trim()) return base;
  const value = String(custom).trim();
  if (value === '~') return homedir();
  if (value.startsWith('~/')) return join(homedir(), value.slice(2));
  return isAbsolute(value) ? value : join(base, value);
}
