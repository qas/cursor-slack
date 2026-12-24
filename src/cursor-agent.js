import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';

export class CursorRunInterrupted extends Error {
  constructor() {
    super('Cursor run interrupted');
    this.name = 'CursorRunInterrupted';
  }
}

export function createConcurrencyLimit(limit) {
  if (!Number.isSafeInteger(limit) || limit <= 0) throw new Error('Cursor process limit must be a positive integer');
  let active = 0;
  const waiting = [];
  return function runLimited(operation) {
    return new Promise((resolve, reject) => {
      const run = () => {
        active += 1;
        Promise.resolve()
          .then(operation)
          .then(resolve, reject)
          .finally(() => {
            active -= 1;
            waiting.shift()?.();
          });
      };
      if (active < limit && waiting.length === 0) run();
      else waiting.push(run);
    });
  };
}

const limitCursorProcesses = createConcurrencyLimit(4);
const runningProcesses = new Set();
const runs = new Map();
let stopping = false;
const shutdownGraceMs = 5_000;

function childEnv(extra = {}) {
  const env = { ...process.env, ...extra };
  for (const name of Object.keys(env)) {
    if (name.startsWith('SLACK_')) delete env[name];
  }
  return env;
}

function signalProcess(child, signal) {
  try {
    if (child.pid === undefined) return;
    if (process.platform === 'win32') child.kill(signal);
    else process.kill(-child.pid, signal);
  } catch (error) {
    if (error?.code !== 'ESRCH') throw error;
  }
}

function run(command, args, options = {}) {
  return limitCursorProcesses(() => {
    if (stopping) throw new Error('Cursor process runner is shutting down');
    if (options.isCurrent && !options.isCurrent()) throw new CursorRunInterrupted();
    return new Promise((resolve, reject) => {
      const child = spawn(command, args, {
        cwd: options.cwd,
        env: childEnv(options.env),
        stdio: ['ignore', 'pipe', 'ignore'],
        detached: process.platform !== 'win32',
      });
      runningProcesses.add(child);
      const tracked = options.runKey ? { child, interrupted: false } : undefined;
      if (options.runKey) runs.set(options.runKey, tracked);
      if (tracked && options.isCurrent && !options.isCurrent()) {
        tracked.interrupted = true;
        signalProcess(child, 'SIGTERM');
      }
      let stdout = '';
      const release = () => {
        runningProcesses.delete(child);
        if (tracked && runs.get(options.runKey)?.child === child) runs.delete(options.runKey);
      };
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk) => { stdout += chunk; });
      child.once('error', () => {
        release();
        reject(tracked?.interrupted ? new CursorRunInterrupted() : new Error('Cursor CLI could not be started'));
      });
      child.once('close', (code) => {
        const interrupted = tracked?.interrupted === true;
        release();
        if (interrupted) return reject(new CursorRunInterrupted());
        if (code !== 0) return reject(new Error('Cursor CLI command failed'));
        resolve(stdout.trim());
      });
    });
  });
}

function waitForClose(child) {
  if (!runningProcesses.has(child)) return Promise.resolve();
  return new Promise((resolve) => child.once('close', resolve));
}

export function interruptRun(runKey) {
  const run = runs.get(runKey);
  if (!run) return false;
  run.interrupted = true;
  signalProcess(run.child, 'SIGTERM');
  return true;
}

export async function stopCursorProcesses() {
  stopping = true;
  const children = [...runningProcesses];
  for (const child of children) signalProcess(child, 'SIGTERM');
  let timeout;
  await Promise.race([
    Promise.all(children.map(waitForClose)),
    new Promise((resolve) => { timeout = setTimeout(resolve, shutdownGraceMs); }),
  ]);
  clearTimeout(timeout);
  const remaining = [...runningProcesses];
  for (const child of remaining) signalProcess(child, 'SIGKILL');
  await Promise.all(remaining.map(waitForClose));
}

/** @internal */
export function resetCursorAgentTestState() {
  stopping = false;
}

export function createChat() {
  return randomUUID();
}

function promptArgs({ chatId, prompt, workspace, model }) {
  return [
    'agent',
    '--resume',
    chatId,
    ...(model ? ['--model', model] : []),
    '-p',
    prompt,
    '-f',
    '--trust',
    '--approve-mcps',
    '--workspace',
    workspace,
    '--output-format',
    'stream-json',
  ];
}

function assistantMessages(output) {
  let events;
  try {
    events = output.split('\n').filter(Boolean).map((line) => JSON.parse(line));
  } catch {
    throw new Error('Cursor CLI returned invalid stream JSON');
  }
  const messages = events
    .filter((event) => event.type === 'assistant' && Array.isArray(event.message?.content))
    .map((event) => event.message.content
      .filter((item) => item.type === 'text' && typeof item.text === 'string')
      .map((item) => item.text)
      .join('')
      .trim())
    .filter(Boolean);
  if (messages.length === 0) throw new Error('Cursor CLI returned no response');
  return messages;
}

export async function askAgent({ chatId, prompt, workspace, model, newSession = false, runKey, env, isCurrent }) {
  void newSession;
  const output = await run('cursor', promptArgs({ chatId, prompt, workspace, model }), { cwd: workspace, runKey, env, isCurrent });
  return assistantMessages(output);
}

export async function initializeChat({ chatId, prompt, workspace, model, newSession = false, runKey, env, isCurrent }) {
  void newSession;
  await run('cursor', promptArgs({ chatId, prompt, workspace, model }), { cwd: workspace, runKey, env, isCurrent });
}
