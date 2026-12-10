const HALT = /^(?:hey |ok |okay |please )*(?:no |nah )*(?:just )?(?:stop|cancel|abort|halt|never mind)(?: (?:that|it|this|now|please))?$/;

export function isStopMessage(text) {
  const stripped = text
    .replace(/<@[A-Z0-9]+>/gi, ' ')
    .replace(/<![A-Z0-9]+>/gi, ' ')
    .replace(/\bcursor agent\b/gi, ' ')
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
  return HALT.test(stripped);
}
