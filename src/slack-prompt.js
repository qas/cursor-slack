function localTimestamp(ms) {
  const date = new Date(ms);
  const pad = (value) => String(value).padStart(2, '0');
  const offsetMin = -date.getTimezoneOffset();
  const sign = offsetMin >= 0 ? '+' : '-';
  const absolute = Math.abs(offsetMin);
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}${sign}${pad(Math.floor(absolute / 60))}:${pad(absolute % 60)}`;
}

export function scheduleCommandText(command, now = Date.now()) {
  return [
    'To manage follow-ups in this same Slack thread, run exactly:',
    `Current local time: ${localTimestamp(now)}`,
    `${command} --list`,
    `${command} --at '<ISO-8601 with offset>' --prompt '<what to do when you wake>'`,
    `${command} --cron '<crontab>' --prompt '<what to do when you wake>'`,
    `${command} --update <job-id> --at '<ISO-8601 with offset>' --prompt '<what to do when you wake>'`,
    `${command} --update <job-id> --cron '<crontab>' --prompt '<what to do when you wake>'`,
    `${command} --cancel <job-id>`,
    'These commands only see and change follow-ups for this Slack thread. --update can omit --at, --cron, or --prompt to keep the current value. Pass either a time or a cron expression, not both.',
    'Cancel and update only pending follow-ups. One that is already running stays until it finishes.',
    '--at runs once. Use the current local time to choose an absolute timestamp with a numeric offset or Z, for example 2026-12-11T09:00:00-05:00.',
    '--cron repeats until cancelled. The expression uses the machine local time. Examples: 0 9 * * 1, @daily.',
    'The process environment authorizes the command. Do not add a thread id or socket.',
  ].join('\n');
}

export function shareCommandText(command) {
  return [
    'To share a local file back into this same Slack thread, run exactly:',
    `${command} --file '<absolute-path>'`,
    `${command} --file '<absolute-path>' --comment '<optional message>'`,
    'These commands upload into this Slack channel and thread. Any readable local path is allowed; Slack upload limits apply.',
    'The process environment authorizes the command. Do not add a thread id or socket.',
  ].join('\n');
}

export function formatScheduledPrompt({ prompt, scheduleCommand, shareCommand }) {
  const parts = [`Scheduled follow-up for this Slack thread. Do this now:\n${prompt}`];
  if (scheduleCommand) parts.push(scheduleCommandText(scheduleCommand));
  if (shareCommand) parts.push(shareCommandText(shareCommand));
  return parts.join('\n\n');
}

export function formatSlackPrompt({ text, userId, botId, botAppId, botName, scheduleCommand, shareCommand, filesPrompt }) {
  const sender = botId
    ? {
      type: 'bot',
      id: botId,
      ...(userId ? { userId, mention: `<@${userId}>` } : {}),
      ...(botAppId ? { appId: botAppId } : {}),
      ...(botName ? { name: botName } : {}),
    }
    : { type: 'user', id: userId, mention: `<@${userId}>` };

  const parts = [`Slack sender: ${JSON.stringify(sender)}\n\nSlack message:\n${text}`];
  if (filesPrompt) parts.push(filesPrompt);
  if (scheduleCommand) parts.push(scheduleCommandText(scheduleCommand));
  if (shareCommand) parts.push(shareCommandText(shareCommand));
  return parts.join('\n\n');
}
