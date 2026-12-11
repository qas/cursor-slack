import assert from 'node:assert/strict';
import { access, mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  cleanFileName,
  downloadSlackFile,
  formatInboundFilesPrompt,
  inboundFilePath,
  looksLikeHtml,
  MAX_INBOUND_FILE_BYTES,
  readResponseBytes,
  safeThreadDirKey,
  saveInboundFiles,
  shareCommand,
} from '../src/slack-files.js';
import { formatScheduledPrompt, formatSlackPrompt, shareCommandText } from '../src/slack-prompt.js';

test('temp path layout uses a sanitized thread key and clean file name', () => {
  assert.equal(cleanFileName('../../evil\nname.pdf'), 'evil_name.pdf');
  assert.equal(cleanFileName(''), 'file');
  assert.equal(safeThreadDirKey('T1:C1:123.456'), 'T1:C1:123.456');
  assert.equal(safeThreadDirKey('T1/C1\\weird'), 'T1_C1_weird');
  const dest = inboundFilePath('T1:C1:1.2', 'F123', 'report.pdf', '/tmp');
  assert.equal(dest, path.join('/tmp', 'cursor-slack-files', 'T1:C1:1.2', 'F123-report.pdf'));
  assert.ok(dest.startsWith(path.join('/tmp', 'cursor-slack-files') + path.sep));
  assert.equal(MAX_INBOUND_FILE_BYTES, 25 * 1024 * 1024);
});

test('HTML download bodies are rejected and never written as content', async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'cursor-slack-files-html-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const destPath = path.join(directory, 'F1-doc.bin');
  assert.equal(looksLikeHtml(Buffer.from('<!DOCTYPE html><html>login</html>')), true);
  assert.equal(looksLikeHtml(Buffer.from('%PDF-1.4')), false);
  await assert.rejects(
    () => downloadSlackFile({
      token: 'xoxb-test',
      url: 'https://files.example/private',
      destPath,
      fetchImpl: async () => new Response('<!DOCTYPE html><html>login</html>', {
        status: 200,
        headers: { 'content-type': 'text/html; charset=utf-8' },
      }),
    }),
    /HTML/,
  );
  await assert.rejects(() => access(destPath));
  await assert.rejects(
    () => downloadSlackFile({
      token: 'xoxb-test',
      url: 'https://files.example/private',
      destPath,
      fetchImpl: async () => new Response('<html><body>redirect</body></html>', {
        status: 200,
        headers: { 'content-type': 'application/octet-stream' },
      }),
    }),
    /HTML/,
  );
  await assert.rejects(() => access(destPath));
});

test('downloads stop once the size cap is exceeded without content-length', async () => {
  let enqueued = 0;
  const stream = new ReadableStream({
    pull(controller) {
      enqueued += 1;
      controller.enqueue(new Uint8Array(8).fill(enqueued));
      if (enqueued >= 8) controller.close();
    },
  });
  const response = new Response(stream, {
    status: 200,
    headers: { 'content-type': 'application/octet-stream' },
  });
  await assert.rejects(() => readResponseBytes(response, 16), (error) => error.code === 'FILE_TOO_LARGE');
  assert.ok(enqueued < 8);
});

test('inbound files save under OS temp with private modes and skip oversize', async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'cursor-slack-files-save-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const result = await saveInboundFiles({
    token: 'xoxb-test',
    threadKey: 'T1:C1:9.9',
    tmpdir: directory,
    maxBytes: 16,
    files: [
      {
        id: 'Fok',
        name: 'note.txt',
        mimetype: 'text/plain',
        size: 5,
        url_private_download: 'https://files.example/note',
      },
      {
        id: 'Fbig',
        name: 'huge.bin',
        mimetype: 'application/octet-stream',
        size: 100,
        url_private_download: 'https://files.example/huge',
      },
      {
        id: 'Fhtml',
        name: 'trap.bin',
        mimetype: 'application/octet-stream',
        size: 4,
        url_private_download: 'https://files.example/trap',
      },
    ],
    fetchImpl: async (url) => {
      if (url.endsWith('/note')) {
        return new Response(Buffer.from('hello'), {
          status: 200,
          headers: { 'content-type': 'text/plain' },
        });
      }
      if (url.endsWith('/trap')) {
        return new Response('<html>x</html>', {
          status: 200,
          headers: { 'content-type': 'text/html' },
        });
      }
      throw new Error(`unexpected url ${url}`);
    },
  });
  assert.equal(result.saved.length, 1);
  assert.equal(result.saved[0].path, path.join(directory, 'cursor-slack-files', 'T1:C1:9.9', 'Fok-note.txt'));
  assert.equal(await readFile(result.saved[0].path, 'utf8'), 'hello');
  const fileMode = (await stat(result.saved[0].path)).mode & 0o777;
  const dirMode = (await stat(path.dirname(result.saved[0].path))).mode & 0o777;
  assert.equal(fileMode, 0o600);
  assert.equal(dirMode, 0o700);
  assert.deepEqual(
    result.skipped.map((item) => ({ name: item.name, reason: item.reason })),
    [
      { name: 'huge.bin', reason: 'exceeds 16 byte size limit' },
      { name: 'trap.bin', reason: 'Slack file download returned HTML' },
    ],
  );
  const prompt = formatInboundFilesPrompt(result);
  assert.match(prompt, /Attached Slack files saved for this turn/);
  assert.match(prompt, /Fok-note\.txt/);
  assert.match(prompt, /Skipped Slack files/);
  assert.match(prompt, /huge\.bin: exceeds 16 byte size limit/);
});

test('agent prompt includes share commands and inbound file paths', () => {
  const share = shareCommand('/usr/bin/node', '/bot/share-cli.js');
  assert.equal(share, `'/usr/bin/node' '/bot/share-cli.js'`);
  const filesPrompt = formatInboundFilesPrompt({
    saved: [{ path: '/tmp/cursor-slack-files/T1/F1-a.pdf', name: 'a.pdf', mimetype: 'application/pdf', size: 12 }],
    skipped: [{ name: 'b.bin', reason: 'exceeds 25 byte size limit' }],
  });
  const prompt = formatSlackPrompt({
    userId: 'U123',
    text: '',
    scheduleCommand: 'node /bot/schedule-cli.js',
    shareCommand: share,
    filesPrompt,
  });
  assert.match(prompt, /\/tmp\/cursor-slack-files\/T1\/F1-a\.pdf \(a\.pdf, application\/pdf, 12 bytes\)/);
  assert.match(prompt, /b\.bin: exceeds 25 byte size limit/);
  assert.match(prompt, /To share a local file back into this same Slack thread, run exactly:/);
  assert.match(prompt, /'\/usr\/bin\/node' '\/bot\/share-cli\.js' --file '<absolute-path>'/);
  assert.match(prompt, /'\/usr\/bin\/node' '\/bot\/share-cli\.js' --file '<absolute-path>' --comment '<optional message>'/);
  assert.match(prompt, /To manage follow-ups in this same Slack thread, run exactly:/);
  const scheduled = formatScheduledPrompt({
    prompt: 'wake',
    scheduleCommand: 'node /bot/schedule-cli.js',
    shareCommand: share,
  });
  assert.match(scheduled, /share-cli\.js' --file '<absolute-path>'/);
  assert.equal(
    shareCommandText(`'/usr/bin/node' '/bot/share-cli.js'`).split('\n')[1],
    `'/usr/bin/node' '/bot/share-cli.js' --file '<absolute-path>'`,
  );
});
