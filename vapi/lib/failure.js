/**
 * A thrown error as one line for the log.
 *
 * fetch reports every network failure as "fetch failed" and keeps the
 * reason in `cause`: ECONNREFUSED (nothing listening there), ENOTFOUND (the
 * name doesn't resolve), a certificate error, or the connection closing
 * mid-answer. A name with several addresses fails with an AggregateError
 * whose message is empty and which holds one error per address. Each
 * distinct reason is added once, after the message.
 *
 * `secrets` maps a name to a value to take out of the line: an HTTP client
 * can quote a header it refuses, and may have turned a key's line breaks
 * into spaces, so each piece of the key goes too.
 */
export const describeFailure = (error, secrets = {}) => {
  let text = withCause(error);
  for (const [name, value] of Object.entries(secrets)) {
    if (typeof value !== 'string' || value.length === 0) continue;
    const pieces = [value, ...value.split(/\s+/)].filter((piece) => piece.length >= 4).sort((a, b) => b.length - a.length);
    for (const piece of pieces) text = text.split(piece).join(`[${name}]`);
  }
  return text.replace(/\s+/g, ' ').trim();
};

const reasonOf = (part) => {
  const code = typeof part?.code === 'string' ? part.code : '';
  const message = typeof part?.message === 'string' ? part.message : '';
  return message.includes(code) ? message : [code, message].filter(Boolean).join(': ');
};

const withCause = (error) => {
  if (!(error instanceof Error)) return String(error);
  const { cause } = error;
  if (!(cause instanceof Error)) return error.message;
  const parts = cause instanceof AggregateError && cause.errors.length > 0 ? cause.errors : [cause];
  // A reason the message already holds adds nothing; that includes an empty one.
  const reasons = [...new Set(parts.map(reasonOf))].filter((reason) => !error.message.includes(reason));
  return reasons.length > 0 ? `${error.message}: ${reasons.join('; ')}` : error.message;
};
