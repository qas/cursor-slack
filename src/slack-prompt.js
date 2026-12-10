export function scheduleCommandText(command) {
  return [
    'To schedule a follow-up in this same Slack thread, run exactly:',
    `${command} --when '<at timespec>' --prompt '<what to do when you wake>'`,
    'at timespec examples: now + 2 hours, 10:00 AM tomorrow.',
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
