// Builds the test server (src/agent.ts) as one program without Bun or node_modules, for the desktop app.
//   bun scripts/build-agent.ts <bun target, e.g. bun-darwin-arm64> <output file>
import { readFileSync } from 'node:fs';
import path from 'node:path';

const [target, outfile] = process.argv.slice(2);
if (!target || !outfile) {
  console.error('Usage: bun scripts/build-agent.ts <bun target> <output file>');
  process.exit(2);
}
const root = path.join(import.meta.dir, '..');
const script = (name: string) => readFileSync(path.join(root, 'k6', name), 'utf8');
const result = await Bun.build({
  entrypoints: [path.join(root, 'src/agent.ts')],
  compile: { target: target as Bun.Build.CompileTarget, outfile },
  minify: { whitespace: true, syntax: true },
  // the k6 scripts travel inside, so the ones on disk cannot be swapped (see src/agent/scripts.ts)
  define: { __K6_SCRIPTS__: JSON.stringify({ runner: script('runner.js'), safety: script('safety.js') }) },
});
if (!result.success) {
  console.error(result.logs.join('\n'));
  process.exit(1);
}
console.log(`Built ${outfile}`);
