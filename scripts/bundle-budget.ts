// Fails when the JavaScript of the first page load is over its budget.
//
// Run: node scripts/bundle-budget.ts   (after "pnpm build"; Node >= 24, no dependencies)
//   Counts what index.html loads, with gzip -9. Parts loaded on demand are listed, not counted.
import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';

const BUDGET_BYTES = 205_000;
const DIST = 'web/dist/';

const size = (path: string): number => execFileSync('gzip', ['-9c', DIST + path]).length;
const html = readFileSync(`${DIST}index.html`, 'utf8');
const first = new Set([...html.matchAll(/"\/(assets\/[^"]+\.js)"/g)].map((m) => m[1]!));
const all = readdirSync(`${DIST}assets`)
  .filter((name) => name.endsWith('.js'))
  .map((name) => `assets/${name}`);

for (const path of all) {
  console.log(
    `${String(size(path)).padStart(8)}  ${first.has(path) ? 'first load' : 'on demand '}  ${path}`,
  );
}
const total = [...first].reduce((sum, path) => sum + size(path), 0);
const ok = first.size > 0 && total <= BUDGET_BYTES;
console.log(`${ok ? 'PASS' : 'FAIL'}  first load ${total} B of ${BUDGET_BYTES} B`);
process.exit(ok ? 0 : 1);
