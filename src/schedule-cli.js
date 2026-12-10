import net from 'node:net';
import { parseArgs } from 'node:util';

const { values } = parseArgs({
  options: {
    when: { type: 'string' },
    prompt: { type: 'string' },
    wake: { type: 'string' },
    socket: { type: 'string' },
  },
});

const socketPath = values.socket || process.env.CURSOR_SCHEDULE_SOCKET;
if (!socketPath) {
  process.stderr.write('schedule socket is missing\n');
  process.exit(1);
}

const request = values.wake
  ? { type: 'wake', jobId: values.wake }
  : {
    type: 'schedule',
    token: process.env.CURSOR_SCHEDULE_TOKEN,
    when: values.when,
    prompt: values.prompt,
  };

if (!values.wake && (!request.token || !request.when || !request.prompt)) {
  process.stderr.write('when, prompt, and schedule token are required\n');
  process.exit(1);
}

const socket = net.createConnection(socketPath);
let response = '';
socket.setEncoding('utf8');
socket.on('connect', () => {
  socket.end(`${JSON.stringify(request)}\n`);
});
socket.on('data', (chunk) => {
  response += chunk;
});
socket.on('error', () => {
  process.stderr.write('schedule bot is not running\n');
  process.exit(1);
});
socket.on('close', () => {
  let parsed;
  try {
    parsed = JSON.parse(response);
  } catch {
    process.stderr.write('schedule bot returned an invalid response\n');
    process.exit(1);
  }
  if (!parsed.ok) {
    process.stderr.write(`${parsed.error ?? 'schedule failed'}\n`);
    process.exit(1);
  }
  if (parsed.jobId) process.stdout.write(`Scheduled ${parsed.jobId} at ${parsed.atTime}\n`);
  process.exit(0);
});
