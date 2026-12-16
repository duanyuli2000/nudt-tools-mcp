import { randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import { copyFile, link, mkdir, open, stat, unlink } from 'node:fs/promises';
import { basename, extname, join } from 'node:path';

export const MAX_DOWNLOAD_BYTES = 150 * 1024 * 1024;
const PDF_TAIL_BYTES = 4096;

export function sanitizeFilename(value) {
  const cleaned = String(value || 'paper.pdf')
    .replace(/[\\/\0-\x1f\x7f]/g, '_')
    .replace(/^\.+/, '')
    .trim()
    .slice(0, 160);
  return cleaned || 'paper.pdf';
}

async function fileExists(path) {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

export async function unusedDestination(filename, directory) {
  const safe = sanitizeFilename(filename);
  const extension = extname(safe);
  const base = safe.slice(0, safe.length - extension.length);
  let candidate = join(directory, safe);
  for (let index = 2; await fileExists(candidate); index += 1) {
    candidate = join(directory, `${base}-${index}${extension}`);
  }
  return candidate;
}

export function contentDispositionFilename(header) {
  if (!header) return null;
  const encoded = header.match(/filename\*=UTF-8''([^;]+)/i)?.[1];
  if (encoded) {
    try { return decodeURIComponent(encoded.replace(/^"|"$/g, '')); } catch {}
  }
  return header.match(/filename="([^"]+)"/i)?.[1] || header.match(/filename=([^;]+)/i)?.[1]?.trim() || null;
}

export function looksLikeHtmlHead(buffer) {
  const head = Buffer.isBuffer(buffer) ? buffer.subarray(0, 512).toString('utf8') : String(buffer || '').slice(0, 512);
  return /^\s*(?:<!doctype\s+html|<html|<head|<body)/i.test(head);
}

export function isValidPdfBuffer(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 8) return false;
  if (buffer.subarray(0, 5).toString('latin1') !== '%PDF-') return false;
  const tail = buffer.subarray(Math.max(0, buffer.length - PDF_TAIL_BYTES)).toString('latin1');
  return tail.includes('%%EOF');
}

export function validatePdfParts({ size, head, tail }) {
  if (!size) return { valid: false, reason: 'empty_file', message: '下载响应为空，未保存文件。' };
  const header = Buffer.isBuffer(head) ? head.subarray(0, 5).toString('latin1') : '';
  if (header !== '%PDF-') {
    return {
      valid: false,
      reason: 'not_pdf',
      message: '响应内容不是有效的 PDF 文件（缺少 %PDF- 文件头），未保存文件。',
    };
  }
  const tailText = Buffer.isBuffer(tail) ? tail.toString('latin1') : '';
  if (!tailText.includes('%%EOF')) {
    return {
      valid: false,
      reason: 'incomplete_pdf',
      message: 'PDF 文件可能不完整（缺少 %%EOF 结束标记），未保存文件。',
    };
  }
  return { valid: true };
}

/**
 * Streams a response to a private temporary file, validates it as a PDF, then
 * commits it atomically without overwriting existing files. Memory usage stays
 * bounded regardless of file size.
 */
export async function savePdfResponse(response, {
  directory,
  suggestedName,
  filename,
  maxBytes = MAX_DOWNLOAD_BYTES,
} = {}) {
  const declaredLength = Number(response.headers?.get?.('content-length') || 0);
  if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
    throw Object.assign(new Error('文件超过 150 MiB 安全上限，请通过全文页面下载。'), {
      code: 'FILE_TOO_LARGE',
      retryable: false,
    });
  }
  if (!response.body) {
    return { status: 'invalid', reason: 'empty_file', message: '下载响应为空，未保存文件。', bytes: 0 };
  }
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const temporary = join(directory, `.nudt-${process.pid}-${randomBytes(8).toString('hex')}.part`);
  const handle = await open(temporary, 'wx', 0o600);
  const reader = response.body.getReader();
  let size = 0;
  let head = Buffer.alloc(0);
  let tail = Buffer.alloc(0);
  let streamError = null;
  try {
    while (true) {
      let chunk;
      try {
        chunk = await reader.read();
      } catch (error) {
        if (error?.name === 'TimeoutError' || error?.name === 'AbortError') {
          const timeoutError = new Error('读取下载响应超时');
          timeoutError.retryable = true;
          timeoutError.category = 'timeout';
          streamError = timeoutError;
        } else {
          streamError = error;
        }
        break;
      }
      const { done, value } = chunk;
      if (done) break;
      const buffer = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
      size += buffer.length;
      if (size > maxBytes) {
        await reader.cancel().catch(() => {});
        streamError = Object.assign(new Error('文件超过 150 MiB 安全上限，请通过全文页面下载。'), {
          code: 'FILE_TOO_LARGE',
          retryable: false,
        });
        break;
      }
      if (head.length < 8) head = Buffer.concat([head, buffer]).subarray(0, 8);
      tail = tail.length
        ? Buffer.concat([tail, buffer]).subarray(-PDF_TAIL_BYTES)
        : Buffer.from(buffer.subarray(Math.max(0, buffer.length - PDF_TAIL_BYTES)));
      let offset = 0;
      while (offset < buffer.length) {
        const { bytesWritten } = await handle.write(buffer, offset, buffer.length - offset, null);
        offset += bytesWritten;
      }
    }
  } catch (error) {
    streamError = streamError || error;
  } finally {
    await handle.close().catch(() => {});
  }
  if (streamError) {
    await unlink(temporary).catch(() => {});
    throw streamError;
  }
  const contentEncoding = String(response.headers?.get?.('content-encoding') || '').toLowerCase();
  if (!contentEncoding && Number.isFinite(declaredLength) && declaredLength > 0 && declaredLength !== size) {
    await unlink(temporary).catch(() => {});
    return {
      status: 'invalid',
      reason: 'incomplete_pdf',
      message: `下载内容长度不完整（声明 ${declaredLength} 字节，实际 ${size} 字节），未保存文件。`,
      bytes: size,
    };
  }
  const validation = validatePdfParts({ size, head, tail });
  if (!validation.valid) {
    await unlink(temporary).catch(() => {});
    return { status: 'invalid', ...validation, bytes: size };
  }
  const suggested = suggestedName || 'paper.pdf';
  let requestedName = sanitizeFilename(filename || suggested);
  if (filename && !extname(requestedName)) {
    const suggestedExt = extname(suggested);
    if (suggestedExt) requestedName += suggestedExt;
  }
  if (!extname(requestedName)) requestedName += '.pdf';
  let destination = null;
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const candidate = await unusedDestination(requestedName, directory);
    try {
      await link(temporary, candidate);
      destination = candidate;
      break;
    } catch (error) {
      if (error?.code === 'EEXIST') continue;
      if (['EPERM', 'ENOSYS', 'EXDEV'].includes(error?.code)) {
        try {
          await copyFile(temporary, candidate, constants.COPYFILE_EXCL);
          destination = candidate;
          break;
        } catch (copyError) {
          if (copyError?.code === 'EEXIST') continue;
          await unlink(temporary).catch(() => {});
          throw copyError;
        }
      }
      await unlink(temporary).catch(() => {});
      throw error;
    }
  }
  if (!destination) {
    await unlink(temporary).catch(() => {});
    throw new Error('无法为下载文件分配唯一文件名。');
  }
  await unlink(temporary).catch(() => {});
  return {
    status: 'saved',
    path: destination,
    filename: basename(destination),
    bytes: size,
    contentType: 'application/pdf',
  };
}
