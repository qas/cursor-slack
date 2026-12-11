import net from 'node:net';
import { parseArgs } from 'node:util';

const { values } = parseArgs({
  options: {
    file: { type: 'string' },
    comment: { type: 'string' },
    socket: { type: 'string' },
  },
});

const socketPath = values.socket || process.env.CURSOR_SCHEDULE_SOCKET;
if (!socketPath) {
  process.stderr.write('schedule socket is missing\n');
  process.exit(1);
}

const token = process.env.CURSOR_SCHEDULE_TOKEN;
if (!token) {
  process.stderr.write('schedule token is required\n');
  process.exit(1);
}
if (!values.file) {
  process.stderr.write('a file path is required\n');
  process.exit(1);
}

const request = {
  type: 'share',
  token,
  file: values.file,
  comment: values.comment,
};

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
    process.stderr.write('share bot returned an invalid response\n');
    process.exit(1);
  }
  if (!parsed.ok) {
    process.stderr.write(`${parsed.error ?? 'share failed'}\n`);
    process.exit(1);
  }
  process.stdout.write(`Shared ${parsed.file}\n`);
  process.exit(0);
});
