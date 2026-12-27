import { readFileSync } from 'node:fs';

/** Prints every invalid variable and exits, so a misconfigured container stops instead of half-working. */
export function onInvalidEnv(issues: readonly { message: string; path?: readonly (PropertyKey | { key: PropertyKey })[] }[]): never {
  const lines = issues.map((i) => {
    const key = i.path?.map((p) => (typeof p === 'object' ? String(p.key) : String(p))).join('.') ?? '?';
    return `  - ${key}: ${i.message}`;
  });
  console.error(`Invalid environment variables:\n${lines.join('\n')}\nSee .env.example for the full list.`);
  process.exit(1);
}

/**
 * Secrets can come from files (Docker and Kubernetes secrets): NAME_FILE=/run/secrets/x sets NAME.
 * The values are not copied into process.env, so child processes and `docker inspect` don't show them.
 */
export function withSecretFiles(source: NodeJS.ProcessEnv, names: readonly string[]): NodeJS.ProcessEnv {
  const out = { ...source };
  const issues: { message: string; path: string[] }[] = [];
  for (const name of names) {
    const file = source[`${name}_FILE`];
    if (!file) continue;
    const fail = (message: string) => issues.push({ message, path: [`${name}_FILE`] });
    if (source[name]) {
      fail(`cannot be used together with ${name}`);
      continue;
    }
    try {
      out[name] = readFileSync(file, 'utf8').replace(/\r?\n$/, '');
      if (!out[name]) fail(`${file} is empty`);
    } catch (err) {
      fail(`cannot read ${file} (${(err as NodeJS.ErrnoException).code ?? 'error'})`);
    }
  }
  if (issues.length) onInvalidEnv(issues);
  return out;
}
