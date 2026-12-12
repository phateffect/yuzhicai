export type SecretEnvironment = Record<string, string | undefined>;

export function resolveSecret(reference: string, env: SecretEnvironment = process.env): string {
  const match = /^env:([A-Za-z_][A-Za-z0-9_]*)$/.exec(reference);
  if (!match) throw new Error("Unsupported secret reference: only env:VARIABLE_NAME is supported");
  const name = match[1]!;
  const value = env[name];
  if (!value) throw new Error(`Secret environment variable is missing or empty: ${name}`);
  if (/[\r\n]/.test(value)) throw new Error(`Secret environment variable contains a forbidden newline: ${name}`);
  return value;
}

export function redact(text: string, secrets: Iterable<string>): string {
  const values = [...secrets].filter(Boolean).sort((left, right) => right.length - left.length);
  let result = text;
  for (const value of values) result = result.replaceAll(value, "[REDACTED]");
  return result;
}

/** Buffer only a trailing prefix that might become a secret in the next chunk. */
export function streamRedactor(secrets: readonly string[], write: (text: string) => void) {
  const values = [...new Set(secrets.filter(Boolean))].sort((left, right) => right.length - left.length);
  let pending = "";
  let finished = false;
  return {
    push(chunk: string) {
      if (finished) return;
      const input = pending + chunk;
      const output: string[] = [];
      let start = 0;
      let index = 0;
      for (; index < input.length;) {
        const remaining = input.length - index;
        const value = values.find((secret) => remaining >= secret.length
          ? input.startsWith(secret, index)
          : secret.startsWith(input.slice(index)));
        if (!value) {
          index++;
          continue;
        }
        if (remaining < value.length) break;
        output.push(input.slice(start, index), "[REDACTED]");
        index += value.length;
        start = index;
      }
      output.push(input.slice(start, index));
      pending = input.slice(index);
      const text = output.join("");
      if (text) write(text);
    },
    flush() {
      finished = true;
      if (pending) write(redact(pending, values));
      pending = "";
    },
  };
}

export function safeErrorMessage(error: unknown, secrets: Iterable<string> = []): string {
  const message = error instanceof Error ? error.message : String(error);
  return redact(message, secrets);
}
