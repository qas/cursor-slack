export function scheduleCommandText(command) {
  return [
    'To manage follow-ups in this same Slack thread, run exactly:',
    `${command} --list`,
    `${command} --when '<at timespec>' --prompt '<what to do when you wake>'`,
    `${command} --cron '<crontab>' --prompt '<what to do when you wake>'`,
    `${command} --update <job-id> --when '<at timespec>' --prompt '<what to do when you wake>'`,
    `${command} --update <job-id> --cron '<crontab>' --prompt '<what to do when you wake>'`,
    `${command} --cancel <job-id>`,
    'These commands only see and change follow-ups for this Slack thread. --update can omit --when, --cron, or --prompt to keep the current value. Pass either a time or a cron expression, not both.',
    'Cancel and update only pending follow-ups. One that is already running stays until it finishes.',
    '--when runs once. at timespec examples: now + 2 hours, 10:00 AM tomorrow.',
    '--cron repeats until cancelled, using the machine local time. Examples: 0 9 * * 1, @daily.',
    'The process environment authorizes the command. Do not add a thread id or socket.',
  ].join('\n');
}

export function formatScheduledPrompt({ prompt, scheduleCommand }) {
  return `Scheduled follow-up for this Slack thread. Do this now:\n${prompt}\n\n${scheduleCommandText(scheduleCommand)}`;
}

export function formatSlackPrompt({ text, userId, botId, botAppId, botName, scheduleCommand }) {
  const sender = botId
    ? {
      type: 'bot',
      id: botId,
      ...(userId ? { userId, mention: `<@${userId}>` } : {}),
      ...(botAppId ? { appId: botAppId } : {}),
      ...(botName ? { name: botName } : {}),
    }
    : { type: 'user', id: userId, mention: `<@${userId}>` };

  const body = `Slack sender: ${JSON.stringify(sender)}\n\nSlack message:\n${text}`;
  if (!scheduleCommand) return body;
  return `${body}\n\n${scheduleCommandText(scheduleCommand)}`;
}
