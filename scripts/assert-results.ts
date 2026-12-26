// Fails when a test was skipped or failed, or when fewer tests ran than expected.
//
// Run: node scripts/assert-results.ts <report.json> <minimum>   (Node >= 24, no dependencies)
//   Reads the JSON report of Vitest and of Playwright. Raise the minimum in ci.yml with every new test.
import { readFileSync } from 'node:fs';

interface Report {
  /** Vitest */
  numPassedTests?: number;
  numFailedTests?: number;
  numPendingTests?: number;
  numTodoTests?: number;
  success?: boolean;
  /** Playwright */
  stats?: { expected: number; unexpected: number; flaky: number; skipped: number };
  errors?: unknown[];
}

const [file = '', minimum = ''] = process.argv.slice(2);
const report = JSON.parse(readFileSync(file, 'utf8')) as Report;
const { stats } = report;
const passed = stats ? stats.expected + stats.flaky : (report.numPassedTests ?? 0);
const failed = stats ? stats.unexpected : (report.numFailedTests ?? 0);
const skipped = stats ? stats.skipped : (report.numPendingTests ?? 0) + (report.numTodoTests ?? 0);

const broken = report.success === false || (report.errors?.length ?? 0) > 0;

const ok =
  !broken && failed === 0 && skipped === 0 && Number(minimum) > 0 && passed >= Number(minimum);
console.log(
  `${ok ? 'PASS' : 'FAIL'}  ${file}: ${passed} passed (at least ${minimum || '?'}), ${failed} failed, ${skipped} skipped${broken ? ', errors outside the tests' : ''}`,
);
// It counts, but somebody should look at it. GitHub shows this line on the page of the run.
if (stats?.flaky) console.log(`::warning::${file}: ${stats.flaky} passed only on the second try`);
process.exit(ok ? 0 : 1);
