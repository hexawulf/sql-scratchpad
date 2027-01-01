// Contract test for .github/workflows/release.yml (S+ release criteria).
//
// The release workflow must stay tag-gated and least-privilege, keep every action
// SHA-pinned and every checkout credential-free, build and Trivy-scan BOTH images
// for BOTH architectures before any registry login, block the push on any fixable
// CRITICAL or HIGH, attest both pushed images, and publish a GitHub release from
// CHANGELOG.md with SBOM files and SHA256SUMS.
//
// Run: node scripts/release-workflow.test.ts   (Node >= 24, no dependencies)
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const wf = readFileSync(`${ROOT}.github/workflows/release.yml`, 'utf8');
const ci = readFileSync(`${ROOT}.github/workflows/ci.yml`, 'utf8');

let pass = 0;
let fail = 0;
function check(name: string, ok: boolean, detail: unknown = ''): void {
  if (ok) {
    pass += 1;
    console.log(`PASS  ${name}`);
  } else {
    fail += 1;
    console.log(`FAIL  ${name} ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`);
  }
}

// Split the `jobs:` map into blocks keyed by job id (two-space indented keys).
function jobBlocks(text: string): Record<string, string> {
  const start = text.indexOf('\njobs:\n');
  const body = start >= 0 ? text.slice(start + 7) : '';
  const blocks: Record<string, string> = {};
  const re = /^ {2}([A-Za-z0-9_-]+):\s*$/gm;
  const marks = [...body.matchAll(re)];
  marks.forEach((m, i) => {
    const end = i + 1 < marks.length ? marks[i + 1]!.index : body.length;
    blocks[m[1]!] = body.slice(m.index, end);
  });
  return blocks;
}

function permissionsOf(block: string): Record<string, string> {
  const m = block.match(/\n {4}permissions:\s*\n((?: {6}[a-z-]+:\s*[a-z]+.*\n)+)/);
  const perms: Record<string, string> = {};
  if (!m) return perms;
  for (const line of m[1]!.split('\n')) {
    const p = line.match(/^ {6}([a-z-]+):\s*([a-z]+)/);
    if (p) perms[p[1]!] = p[2]!;
  }
  return perms;
}

const jobs = jobBlocks(wf);
const scan = jobs.scan ?? '';
const publish = jobs.publish ?? '';
const release = jobs.release ?? '';
const files = readFileSync(`${ROOT}scripts/release-files.sh`, 'utf8');
const hub = jobs['hub-description'] ?? '';

// 1. Trigger: release tags only.
check('triggered by tags v*.*.*', /on:\s*\n\s+push:\s*\n\s+tags:\s*\n\s+- 'v\*\.\*\.\*'/.test(wf));
check('no pull_request trigger', !/\n\s*pull_request:/.test(wf));
check(
  'top-level permissions are contents: read',
  /^permissions:\s*\n {2}contents: read\s*$/m.test(wf),
);
check(
  'jobs ci, scan, publish, hub-description, release exist',
  ['ci', 'scan', 'publish', 'hub-description', 'release'].every((j) => j in jobs),
  Object.keys(jobs),
);

// 2. Least privilege per job.
const scanPerms = permissionsOf(scan);
check(
  'scan: only contents read + security-events write',
  JSON.stringify(scanPerms) === JSON.stringify({ contents: 'read', 'security-events': 'write' }),
  scanPerms,
);
check('scan: no environment and no secrets', !/environment:/.test(scan) && !/secrets\./.test(scan));
const publishPerms = permissionsOf(publish);
check(
  'publish: only contents read + id-token write + attestations write',
  JSON.stringify(publishPerms) ===
    JSON.stringify({ contents: 'read', 'id-token': 'write', attestations: 'write' }),
  publishPerms,
);
check('publish: environment release', /\n {4}environment: release\s*\n/.test(publish));
const releasePerms = permissionsOf(release);
check(
  'release: only contents write',
  JSON.stringify(releasePerms) === JSON.stringify({ contents: 'write' }),
  releasePerms,
);
check('release: no secrets', !/secrets\./.test(release));
check('hub-description: separate job after publish (CICD-002)', /needs: \[publish\]/.test(hub));

// 3. Ordering: CI → scan → publish → release.
check('scan needs ci', /\n {4}needs: \[ci\]/.test(scan));
check('publish needs scan', /\n {4}needs: \[ci, scan\]/.test(publish));
check('release needs publish', /\n {4}needs: \[publish\]/.test(release));
check(
  'registry login only in publish',
  (wf.match(/docker\/login-action@/g) || []).length === 1 && /docker\/login-action@/.test(publish),
);

// 4. Pins and credentials.
const uses = [...(wf + ci).matchAll(/uses:\s*([^\s]+)\s*(?:#\s*(.+))?$/gm)]
  .map((m) => ({ ref: m[1]!, comment: m[2] ?? '' }))
  .filter((u) => !u.ref.startsWith('./'));
check(
  'all actions pinned to full SHAs',
  uses.every((u) => /@[0-9a-f]{40}$/.test(u.ref)),
  uses,
);
check(
  'every SHA pin carries a version comment',
  uses.every((u) => /^v?\d/.test(u.comment)),
  uses,
);
check(
  'all checkouts set persist-credentials: false',
  ((wf + ci).match(/persist-credentials:\s*false/g) || []).length ===
    ((wf + ci).match(/uses: actions\/checkout@/g) || []).length,
);
for (const [name, step, pin] of [
  ['QEMU', /uses: docker\/setup-qemu-action@/g, /\n {10}image: \S+@sha256:[0-9a-f]{64}\n/g],
  [
    'Buildx',
    /uses: docker\/setup-buildx-action@/g,
    /driver-opts: image=\S+@sha256:[0-9a-f]{64}\n/g,
  ],
] as const) {
  const steps = (wf.match(step) || []).length;
  check(`${name} runs a pinned image`, steps > 0 && (wf.match(pin) || []).length === steps);
}
check(
  'tagged commit must be on main',
  /merge-base --is-ancestor "\$\{TARGET_SHA\}" refs\/remotes\/origin\/main/.test(publish),
);
check('tag must match package.json version', /package\.json version/.test(publish));
check(
  'the changelog section is checked before the registry login',
  publish.indexOf('release-files.sh notes "$pkg_version"') > 0 &&
    publish.indexOf('release-files.sh notes "$pkg_version"') <
      publish.indexOf('docker/login-action@'),
);

// 5. Every image build refreshes the OS package layer.
const builds = (wf.match(/uses: docker\/build-push-action@/g) || []).length;
check('six image builds (4 scan + 2 push)', builds === 6, builds);
check(
  'every image build passes APT_REFRESH=${{ github.run_id }}',
  (wf.match(/APT_REFRESH=\$\{\{ github\.run_id \}\}/g) || []).length === builds,
);
check('every image build uses pull: true', (wf.match(/pull: true/g) || []).length === builds);

// 6. Scan builds: both images, both architectures, loaded locally, never pushed.
for (const [img, file] of [
  ['app', 'Dockerfile'],
  ['db', 'db/Dockerfile'],
] as const) {
  for (const arch of ['amd64', 'arm64']) {
    const re = new RegExp(
      `name: Build ${img} ${arch} for the scan[\\s\\S]*?file: ${file.replace('/', '\\/')}[\\s\\S]*?platforms: linux/${arch}[\\s\\S]*?load: true[\\s\\S]*?push: false[\\s\\S]*?tags: sqlsp-scan/${img}:${arch}`,
    );
    check(`scan build ${img} ${arch}`, re.test(scan));
  }
}

// 7. Trivy gate: pinned image, all four scans, CRITICAL and HIGH both block.
check(
  'trivy image pinned by version and digest',
  /aquasec\/trivy:[0-9.]+@sha256:[0-9a-f]{64}/.test(scan),
);
check('no trivy-action', !/aquasecurity\/trivy-action/.test(wf));
for (const t of ['app:amd64', 'app:arm64', 'db:amd64', 'db:arm64']) {
  check(`trivy scans sqlsp-scan/${t}`, new RegExp(`sqlsp-scan/${t}`).test(scan));
}
check(
  'trivy uses --ignore-unfixed for the gate',
  /--severity CRITICAL,HIGH --ignore-unfixed/.test(scan),
);
check(
  'gate fails on CRITICAL or HIGH',
  /name: Trivy gate \(fixable CRITICAL and HIGH\)/.test(scan) &&
    /if \[ "\$CRIT" -eq 0 \] && \[ "\$HIGH" -eq 0 \]; then/.test(scan),
);
check('SARIF uploaded for all four images', (scan.match(/upload-sarif@/g) || []).length === 4);

// 8. Push builds and attestation (each attestation field must sit in the same step).
const SAME_STEP = '(?:(?!- name:)[\\s\\S])*?';
for (const [img, id] of [
  ['sql-scratchpad', 'push_app'],
  ['sql-scratchpad-db', 'push_db'],
] as const) {
  check(`${img}: push step id ${id}`, new RegExp(`id: ${id}\\n`).test(publish));
  check(
    `${img}: attested with push-to-registry`,
    new RegExp(
      `actions/attest-build-provenance@[0-9a-f]{40}${SAME_STEP}subject-name: index\\.docker\\.io/0xwulf/${img}\\n${SAME_STEP}subject-digest: \\$\\{\\{ steps\\.${id}\\.outputs\\.digest \\}\\}${SAME_STEP}push-to-registry: true`,
    ).test(publish),
  );
}
check(
  'push builds keep the SBOM, from a pinned generator',
  (publish.match(/sbom: generator=docker\/buildkit-syft-scanner:\S+@sha256:[0-9a-f]{64}\n/g) || [])
    .length === 2,
);
check(
  'push builds keep provenance: mode=max',
  (publish.match(/provenance: mode=max/g) || []).length === 2,
);
check(
  'push builds are multi-arch',
  (publish.match(/platforms: linux\/amd64,linux\/arm64/g) || []).length === 2,
);

// 9. GitHub release with assets.
check(
  'release job uses release-files.sh for notes and SBOMs',
  /release-files\.sh notes/.test(release) && /release-files\.sh sbom/.test(release),
);
check('notes come from CHANGELOG.md via awk', /awk[\s\S]*CHANGELOG\.md/.test(files));
check('notes must be non-empty', /no non-empty section for/.test(files));
check(
  'SBOM extracted with imagetools for both images and both archs',
  /imagetools inspect/.test(files) &&
    /--format '\{\{json \.SBOM\}\}'/.test(files) &&
    /for img in sql-scratchpad sql-scratchpad-db/.test(files) &&
    /for arch in amd64 arm64/.test(files),
);
check('SBOM files are SPDX documents', /SPDXRef-DOCUMENT/.test(files));
check('SHA256SUMS asset', /sha256sum .*>SHA256SUMS/.test(files));
check('gh release create --verify-tag', /gh release create "\$TAG" --verify-tag/.test(release));
check(
  'existing release gets assets uploaded',
  /gh release upload "\$TAG" .*--clobber/.test(release),
);

// Nothing may switch a gate off: every condition and every exception is listed here.
const lines = (text: string, key: string): string[] =>
  [...text.matchAll(new RegExp(`^ *(?:- )?${key}:.*$`, 'gm'))].map(([line]) => line.trim());
const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);
const sarif = "if: always() && steps.trivy.outcome == 'success'";
const repo = "if: github.repository == 'hexawulf/sql-scratchpad'";
check(
  'release: only the four SARIF uploads may fail',
  same(lines(wf, 'continue-on-error'), Array(4).fill('continue-on-error: true')) &&
    (wf.match(/continue-on-error: true\n +uses: github\/codeql-action\/upload-sarif@/g) || [])
      .length === 4,
);
check(
  'release: no other condition',
  same(lines(wf, 'if'), [repo, sarif, sarif, sarif, sarif, repo, repo, repo]),
  lines(wf, 'if'),
);
check('CI: no condition, no step may fail', lines(ci, '(?:if|continue-on-error)').length === 0);
check(
  'permissions: one block for the workflow, and one for each job that needs more',
  lines(wf, 'permissions').length === 4 &&
    lines(ci, 'permissions').length === 1 &&
    Object.keys(permissionsOf(jobs.ci ?? '')).length === 0 &&
    Object.keys(permissionsOf(hub)).length === 0,
);
check(
  'no step hides a failure',
  !/\|\| true(?!' EXIT)|\|\| :|set \+e|exit 0|\|\| exit 0/.test(
    (wf + ci).replaceAll('2>/dev/null || true', ''),
  ),
);
const gate = /name: Trivy gate[^\n]*\n[\s\S]*?run: \|\n([\s\S]*?)\n\n/.exec(wf)?.[1] ?? '';
const gateFor = (CRIT: string, HIGH: string): number | null =>
  spawnSync('bash', ['-e', '-c', gate], { env: { ...process.env, CRIT, HIGH } }).status;
check(
  'the gate itself passes 0/0 and stops 1/0, 0/1 and missing numbers',
  same([gateFor('0', '0'), gateFor('1', '0'), gateFor('0', '1'), gateFor('', '')], [0, 1, 1, 1]),
);

// 10. .trivyignore entries (if any) carry a reason and an expiry.
if (existsSync(`${ROOT}.trivyignore`)) {
  const lines = readFileSync(`${ROOT}.trivyignore`, 'utf8')
    .split('\n')
    .filter((l) => /^(CVE|GHSA)-/.test(l));
  check(
    '.trivyignore entries carry exp:YYYY-MM-DD',
    lines.every((l) => / exp:\d{4}-\d{2}-\d{2}/.test(l)),
    lines,
  );
}

// 11. CI: the checks of a release run on every pull request.
for (const step of [
  'node scripts/release-workflow.test.ts',
  'node scripts/leak-guard.ts',
  'node scripts/bundle-budget.ts',
  'bash scripts/release-files.sh',
  'bash scripts/compose-smoke.sh',
]) {
  check(`CI runs ${step}`, ci.includes(step));
}
check(
  'CI checks the results of all four test runs',
  (ci.match(/node scripts\/assert-results\.ts/g) || []).length === 4,
);
check(
  'CI needs no write permission (the release calls it with contents: read)',
  /^permissions:\s*\n {2}contents: read\s*$/m.test(ci) && !/:\s*write\b/.test(ci),
);
// The ruleset protect-main requires exactly these names.
for (const name of [
  'Lint, Build, Unit & Integration Tests',
  'E2E Tests (Playwright Chromium)',
  'Security Scans (Audit, Trivy, Hadolint, Actionlint)',
]) {
  check(`CI job "${name}"`, ci.includes(`\n    name: ${name}\n`));
}

// 12. Images: not root, and every OS layer can be refreshed.
const appImage = readFileSync(`${ROOT}Dockerfile`, 'utf8');
const dbImage = readFileSync(`${ROOT}db/Dockerfile`, 'utf8');
check(
  'the app image is built with a pinned Dockerfile syntax',
  /^# syntax=docker\/dockerfile:1@sha256:[0-9a-f]{64}\n/.test(appImage),
);
check('the app image runs as node', /^USER node$/m.test(appImage));
check(
  'both images have the APT_REFRESH layer',
  [appImage, dbImage].every((text) => /^ARG APT_REFRESH=/m.test(text)),
);

console.log(`release-workflow contract: passed: ${pass}  failed: ${fail}`);
process.exit(fail ? 1 : 0);
