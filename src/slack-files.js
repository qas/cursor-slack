import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

/** Hard cap for inbound Slack file downloads (25 MiB). */
export const MAX_INBOUND_FILE_BYTES = 25 * 1024 * 1024;

function shellQuote(value) {
  return `'${String(value).replaceAll("'", `'\\''`)}'`;
}

export function shareCommand(execPath, shareCli) {
  return `${shellQuote(execPath)} ${shellQuote(shareCli)}`;
}

export function messageHasFiles(event) {
  return Array.isArray(event?.files) && event.files.some((file) => file && typeof file.id === 'string');
}

export function shouldAcceptInboundEvent({ subtype, isBot = false }) {
  if (!subtype) return true;
  if (subtype === 'file_share') return true;
  if (subtype === 'bot_message') return isBot;
  return false;
}

export function isSelfSlackMessage(event, botIdentity) {
  if (!botIdentity) return false;
  if (botIdentity.userId && event?.user === botIdentity.userId) return true;
  if (botIdentity.botId && event?.bot_id === botIdentity.botId) return true;
  return false;
}

export function cleanFileName(name) {
  const base = path.basename(String(name ?? 'file').replaceAll('\0', ''));
  const cleaned = base.replace(/[\x00-\x1f\x7f/\\]/g, '_').replace(/^\.+/, '_').trim();
  return cleaned || 'file';
}

export function safeThreadDirKey(threadKey) {
  const cleaned = String(threadKey ?? '')
    .replace(/[^A-Za-z0-9._:-]+/g, '_')
    .replace(/[/\\]/g, '_')
    .slice(0, 200);
  return cleaned || 'thread';
}

export function inboundFilePath(threadKey, fileId, name, tmpdir = os.tmpdir()) {
  const id = String(fileId ?? 'file').replace(/[^A-Za-z0-9._-]+/g, '_');
  return path.join(tmpdir, 'cursor-slack-files', safeThreadDirKey(threadKey), `${id}-${cleanFileName(name)}`);
}

export function looksLikeHtml(bytes) {
  if (!Buffer.isBuffer(bytes) || bytes.length === 0) return false;
  const sample = bytes.subarray(0, Math.min(bytes.length, 512)).toString('utf8').trimStart().toLowerCase();
  return sample.startsWith('<!doctype html') || sample.startsWith('<html') || sample.startsWith('<head') || sample.startsWith('<body');
}

async function ensurePrivateDir(directory) {
  await fs.mkdir(directory, { recursive: true, mode: 0o700 });
  await fs.chmod(directory, 0o700);
}

function tooLargeError() {
  const error = new Error('Slack file exceeds size limit');
  error.code = 'FILE_TOO_LARGE';
  return error;
}

export async function readResponseBytes(response, maxBytes) {
  const contentLength = Number(response.headers.get('content-length'));
  if (Number.isFinite(contentLength) && contentLength > maxBytes) throw tooLargeError();
  if (!response.body || typeof response.body.getReader !== 'function') {
    const bytes = Buffer.from(await response.arrayBuffer());
    if (bytes.length > maxBytes) throw tooLargeError();
    return bytes;
  }
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    const chunk = Buffer.from(value);
    total += chunk.length;
    if (total > maxBytes) {
      await reader.cancel().catch(() => {});
      throw tooLargeError();
    }
    chunks.push(chunk);
  }
  return chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, total);
}

export async function downloadSlackFile({
  token,
  url,
  destPath,
  maxBytes = MAX_INBOUND_FILE_BYTES,
  fetchImpl = fetch,
}) {
  if (typeof token !== 'string' || !token) throw new Error('Slack file download token is required');
  if (typeof url !== 'string' || !url) throw new Error('Slack file download URL is required');
  const response = await fetchImpl(url, {
    headers: { Authorization: `Bearer ${token}` },
    redirect: 'follow',
  });
  if (!response.ok) throw new Error(`Slack file download failed (${response.status})`);
  const contentType = response.headers.get('content-type') ?? '';
  if (/text\/html/i.test(contentType)) throw new Error('Slack file download returned HTML');
  const bytes = await readResponseBytes(response, maxBytes);
  if (looksLikeHtml(bytes) || /text\/html/i.test(contentType)) throw new Error('Slack file download returned HTML');
  await ensurePrivateDir(path.dirname(destPath));
  await fs.writeFile(destPath, bytes, { mode: 0o600 });
  await fs.chmod(destPath, 0o600);
  return { path: destPath, bytes: bytes.length };
}

export async function saveInboundFiles({
  token,
  files,
  threadKey,
  maxBytes = MAX_INBOUND_FILE_BYTES,
  tmpdir = os.tmpdir(),
  fetchImpl = fetch,
}) {
  const saved = [];
  const skipped = [];
  for (const file of files ?? []) {
    if (!file || typeof file.id !== 'string') continue;
    const name = typeof file.name === 'string' && file.name ? file.name : 'file';
    const mimetype = typeof file.mimetype === 'string' ? file.mimetype : 'application/octet-stream';
    const declaredSize = typeof file.size === 'number' ? file.size : undefined;
    if (declaredSize !== undefined && declaredSize > maxBytes) {
      skipped.push({ id: file.id, name, reason: `exceeds ${maxBytes} byte size limit` });
      continue;
    }
    const url = file.url_private_download || file.url_private;
    if (typeof url !== 'string' || !url) {
      skipped.push({ id: file.id, name, reason: 'missing private download URL' });
      continue;
    }
    const destPath = inboundFilePath(threadKey, file.id, name, tmpdir);
    try {
      const downloaded = await downloadSlackFile({ token, url, destPath, maxBytes, fetchImpl });
      saved.push({
        id: file.id,
        name,
        mimetype,
        size: downloaded.bytes,
        path: downloaded.path,
      });
    } catch (error) {
      if (error?.code === 'FILE_TOO_LARGE') {
        skipped.push({ id: file.id, name, reason: `exceeds ${maxBytes} byte size limit` });
        continue;
      }
      skipped.push({
        id: file.id,
        name,
        reason: error instanceof Error ? error.message : 'download failed',
      });
    }
  }
  return { saved, skipped };
}

export function formatInboundFilesPrompt({ saved = [], skipped = [] }) {
  const lines = [];
  if (saved.length > 0) {
    lines.push('Attached Slack files saved for this turn (absolute paths):');
    for (const file of saved) {
      lines.push(`- ${file.path} (${file.name}, ${file.mimetype}, ${file.size} bytes)`);
    }
  }
  if (skipped.length > 0) {
    lines.push('Skipped Slack files:');
    for (const file of skipped) {
      lines.push(`- ${file.name}: ${file.reason}`);
    }
  }
  return lines.join('\n');
}

export async function shareFileToSlack({ client, channel, threadTs, filePath, comment }) {
  if (typeof filePath !== 'string' || !filePath.trim()) throw new Error('share file path is required');
  const absolute = path.resolve(filePath.trim());
  await fs.access(absolute);
  const filename = path.basename(absolute);
  const upload = {
    file: absolute,
    filename,
    channel_id: channel,
  };
  if (threadTs) upload.thread_ts = threadTs;
  if (typeof comment === 'string' && comment.trim()) upload.initial_comment = comment.trim();
  await client.files.uploadV2(upload);
  return { file: absolute, channel, threadTs: threadTs ?? null };
}
