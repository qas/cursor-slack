import net from 'node:net';
import { parseArgs } from 'node:util';

const { values } = parseArgs({
  options: {
    when: { type: 'string' },
    prompt: { type: 'string' },
    wake: { type: 'string' },
    socket: { type: 'string' },
    cron: { type: 'string' },
    list: { type: 'boolean' },
    cancel: { type: 'string' },
    update: { type: 'string' },
  },
});

const socketPath = values.socket || process.env.CURSOR_SCHEDULE_SOCKET;
if (!socketPath) {
  process.stderr.write('schedule socket is missing\n');
  process.exit(1);
}

const token = process.env.CURSOR_SCHEDULE_TOKEN;
const request = values.wake
  ? { type: 'wake', jobId: values.wake }
  : values.list
    ? { type: 'list', token }
    : values.cancel
      ? { type: 'cancel', token, jobId: values.cancel }
      : values.update
        ? { type: 'update', token, jobId: values.update, when: values.when, prompt: values.prompt, cron: values.cron }
        : { type: 'schedule', token, when: values.when, prompt: values.prompt, cron: values.cron };

if (!values.wake && !token) {
  process.stderr.write('schedule token is required\n');
  process.exit(1);
}
if (request.type === 'schedule' && !request.prompt) {
  process.stderr.write('a prompt is required\n');
  process.exit(1);
}
if (request.type === 'schedule' && !request.when && !request.cron) {
  process.stderr.write('a time or a cron expression is required\n');
  process.exit(1);
}
if (request.type === 'schedule' && request.when && request.cron) {
  process.stderr.write('pass a time or a cron expression, not both\n');
  process.exit(1);
}
if (request.type === 'update' && !request.when && !request.cron && !request.prompt) {
  process.stderr.write('a time, a cron expression, or a prompt is required\n');
  process.exit(1);
}
if (request.type === 'update' && request.when && request.cron) {
  process.stderr.write('pass a time or a cron expression, not both\n');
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
  if (Array.isArray(parsed.jobs)) {
    if (parsed.jobs.length === 0) process.stdout.write('No follow-ups.\n');
    else {
      for (const job of parsed.jobs) {
        const next = job.cron && job.status === 'pending' && job.nextAt ? ` next ${new Date(job.nextAt).toISOString()}` : '';
        const when = job.cron ? `cron ${job.cron}${next}` : `at ${job.atTime ?? 'unknown'}`;
        process.stdout.write(`${job.jobId} ${job.status} ${when}\n${job.prompt}\n`);
      }
    }
  } else if (parsed.status === 'cancelled') process.stdout.write(`Cancelled ${parsed.jobId}\n`);
  else if (parsed.jobId && parsed.cron) process.stdout.write(`Scheduled ${parsed.jobId} cron ${parsed.cron}\n`);
  else if (parsed.jobId && parsed.atTime) process.stdout.write(`Scheduled ${parsed.jobId} at ${parsed.atTime}\n`);
  else if (parsed.jobId) process.stdout.write(`Updated ${parsed.jobId}\n`);
  process.exit(0);
});
