import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { scriptsHash } from './protocol.js';

/** Set by scripts/build-agent.ts: a single-file program carries the k6 scripts inside. */
declare const __K6_SCRIPTS__: { runner: string; safety: string } | undefined;

const read = (name: string) => readFileSync(path.join(import.meta.dirname, '../../k6', name), 'utf8');
const scripts = typeof __K6_SCRIPTS__ === 'undefined' ? { runner: read('runner.js'), safety: read('safety.js') } : __K6_SCRIPTS__;

export const ownScriptsHash = scriptsHash(scripts.runner, scripts.safety);

/** Writes the k6 scripts for one run and returns the path of the main one. LoadLab never sends any. */
export function writeScripts(dir: string): string {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(path.join(dir, 'safety.js'), scripts.safety);
  const runner = path.join(dir, 'runner.js');
  writeFileSync(runner, scripts.runner);
  return runner;
}
