// Writes docs/openapi.json, or checks that it is current: bun src/openapi.ts [--check]
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { buildOpenApi } from './lib/openapi.js';

const file = path.join(import.meta.dirname, '../../docs/openapi.json');
const text = JSON.stringify(buildOpenApi(), null, 2) + '\n';
if (!process.argv.includes('--check')) {
  writeFileSync(file, text);
  console.log(`Wrote ${path.relative(process.cwd(), file)}`);
} else if (readFileSync(file, 'utf8') === text) {
  console.log('docs/openapi.json is current');
} else {
  console.error("docs/openapi.json is out of date. Run 'bun run openapi' and commit it.");
  process.exit(1);
}
