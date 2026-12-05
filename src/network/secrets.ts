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

export function safeErrorMessage(error: unknown, secrets: Iterable<string> = []): string {
  const message = error instanceof Error ? error.message : String(error);
  return redact(message, secrets);
}
