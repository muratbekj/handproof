/**
 * A copy of process.env with every HANDPROOF_* variable removed, so tests do
 * not inherit identity or repo overrides from the shell that runs them.
 */
export function testEnv(
  extra: Record<string, string> = {},
): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (!key.startsWith("HANDPROOF_")) env[key] = value;
  }
  return { ...env, ...extra };
}
