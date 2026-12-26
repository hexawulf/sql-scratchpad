// Fails when a tracked file or the built web app contains something that must not be public:
// private network addresses, home directories, e-mail addresses other than the project's own,
// internal host names, or keys and tokens.
//
// Run: node scripts/leak-guard.ts [directory]   (Node >= 24, no dependencies)
//   Without an argument it scans all tracked files and web/dist, which must exist.
//   LEAK_GUARD_HOSTS: a file with the internal host names. Without it they are not checked.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const BINARY = /\.(?:png|ico|woff2?|gz)$/;
const RULES: { name: string; find: RegExp; allowed?: RegExp }[] = [
  {
    name: 'private address',
    find: /(?<![\w.])(?:10\.\d{1,3}|192\.168|172\.(?:1[6-9]|2\d|3[01])|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7]))\.(?:\d{1,3}|[x*])\.(?:\d{1,3}|[x*])(?![\w.]\d)|(?<![\w:])f[cd][\da-f]{2}:(?:[\da-f]{0,4}:)+/gi,
    // Invented peers in tests, and the default networks of Docker in the documentation.
    allowed: /^(?:10\.0\.0\.\d|172\.1[78]\.0\.[01]|fd00::)$/,
  },
  {
    name: 'home directory',
    find: /\/(?:home|Users)\/[\w.-]+|\/root\/[\w.-]+|\b[A-Z]:\\+Users\\+[\w.-]+/g,
    allowed: /^(?:\/home\/node|\/root\/\.cache)$/,
  },
  {
    name: 'e-mail address',
    find: /[\w.%+-]+@[\w-]+(?:\.[\w-]+)*\.[a-z]{2,}\b/gi,
    allowed: /^(?:dev@0xwulf\.dev|git@github\.com|.+@(?:.+\.)?example\.(?:com|org|net))$/i,
  },
  {
    name: 'key or token',
    find: /-----BEGIN [A-Z ]*PRIVATE KEY-----|\b(?:gh[pousr]_|github_pat_|glpat-|dckr_pat_|npm_|hf_|xox[abprs]-|sk-(?:ant|proj)-|tskey-|A(?:KI|SI|Iz)[aA])[\w-]{16,}/g,
  },
];

// Internal host names, one per line. The list stays out of the repository: hashes of such short names
// can be guessed.
const hostList = process.env.LEAK_GUARD_HOSTS;
const hosts = hostList ? readFileSync(hostList, 'utf8').split(/\s+/).filter(Boolean) : [];
if (hosts.length > 0) {
  const names = hosts.map((name) => name.replace(/[^\w-]/g, '\\$&')).join('|');
  RULES.push({
    name: 'internal host',
    find: new RegExp(`(?<![a-z0-9])(?:${names})(?![a-z0-9])`, 'gi'),
  });
}

/** PowerShell on Windows writes UTF-16, in which no rule would find anything. */
function textOf(file: string): string {
  const bytes = readFileSync(file);
  const encoding = { fffe: 'utf-16le', feff: 'utf-16be' }[bytes.toString('hex', 0, 2)];
  return new TextDecoder(encoding).decode(bytes);
}

function filesIn(dir: string): string[] {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name));
}

const target = process.argv[2];
if (!target && !existsSync('web/dist/index.html')) {
  console.error('leak guard: web/dist is missing, run "pnpm build" first');
  process.exit(1);
}
const files = target
  ? filesIn(target)
  : [
      ...execFileSync('git', ['ls-files', '-z'], { encoding: 'utf8' })
        .split('\0')
        .filter(existsSync),
      ...filesIn('web/dist'),
    ];

let scanned = 0;
const found: string[] = [];
for (const file of files) {
  if (BINARY.test(file)) continue;
  scanned += 1;
  textOf(file)
    .split('\n')
    .forEach((line, i) => {
      for (const { name, find, allowed } of RULES) {
        for (const [hit] of line.matchAll(find)) {
          if (!allowed?.test(hit)) found.push(`${file}:${i + 1}: ${name}`);
        }
      }
    });
}
// The value itself stays out of the CI log.
for (const line of found) console.error(line);
console.log(
  `leak guard: ${scanned} files, ${found.length} found, ${hosts.length || 'no'} host names checked`,
);
process.exit(found.length ? 1 : 0);
