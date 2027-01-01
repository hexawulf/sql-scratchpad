# Changelog

All notable changes to SQL Scratchpad are documented in this file.

## [Unreleased]

## [1.2.1] - 2027-01-01

Security and dependency fixes from a full audit of the code since 1.0.0. Update both images together: the database image has new memory settings, and existing data stays. The report is in [docs/security](https://github.com/hexawulf/sql-scratchpad/blob/main/docs/security/SECURITY_AUDIT_2027-01-01.md).

### Security

- **Comments with `#`:** the server ran a statement that stood behind a `;` inside a `#` comment, although the editor and the preview of a shared link showed it as a comment. Now it is a comment everywhere, also for Explain and in imported files. The same for `--` without a space, as in `5--3`: it is not a comment in MariaDB, and the server took it for one.
- **Time limit:** a visitor could switch off the 5-second limit of a statement. Whatever still runs 30 seconds after the start of a run (75 seconds for an import) is now stopped.
- **Large imports:** a file of a few MB with nothing but very short comments or strings could end the app. The checks of a script need much less memory now.
- **Memory of a session:** one database session can use at most about 40 MB. Dumps with normal line lengths load as before. A very long `INSERT` gets an error that says how to split it.
- **After a restart of the database**, Stop and a cancelled export no longer use the connection number from before the restart, which could belong to another visitor.
- Explain refuses a script with a `DELIMITER` line. The dialog of a shared exercise says how many statements its starter SQL has. The editor marks more characters that are invisible or change the reading order.
- A table name or a `SIGNAL` with an own number can no longer look like a restart of the database.

### Fixed

- A shared schema with very many relations, or a JSON value with thousands of levels, no longer freezes the page.
- Text typed in a background tab is kept as a copy when another window changes the same tab.
- A workspace that had more than 8 tabs open is freed 2 minutes after the last one closes.
- Exercise check: very small and very large `DOUBLE` and `DECIMAL` values with the same value count as equal. An exercise link made earlier whose result has `DOUBLE` values below 0.000001 or from 1e21 must be made again.
- `20-sample-campus.sh` can run while visitors use the site, without a moment in which the Campus tables are missing.

### Changed

- The release stops before the images are published if the changelog has no section for the version.
- Development dependencies: `glob` 15 and `minimatch` 11.0.25 close all open advisories. None of them was in the images.

## [1.2.0] - 2026-12-30

Reset DB is now in the top toolbar, SQL tabs can be renamed by right-clicking (or pressing F2), and new tabs always receive a distinct query number. No change to the database: an existing volume works as it is.

### Added

- **Reset DB in the toolbar and SQL tab renaming:** Reset the selected dataset from the desktop toolbar, or right-click a tab name to rename the file before saving it.

### Fixed

- New SQL tabs always get a distinct number; Escape cancels a rename; renamed filenames stay within Share's 100-UTF-16-unit limit without splitting surrogate pairs; and the toolbar no longer overflows at 768–1159 px.

## [1.1.0] - 2026-12-28

Explain now answers for every common statement, not only for queries. No change to the database: an existing volume works as it is.

### Added

- **Explain works on all common statements:** MariaDB has query plans only for `SELECT`, `INSERT`, `REPLACE`, `UPDATE` and `DELETE`. For `CREATE`, `ALTER`, `DROP`, `TRUNCATE`, `RENAME`, `SHOW`, `SET` and transaction statements, Explain now says in words what the statement does, for example each column and key of a `CREATE TABLE`. `CREATE TABLE … AS SELECT` and `CREATE VIEW` also show the plan of their query. Explain does not run these statements.

### Fixed

- Explain on `INSERT … VALUES` says that it writes new rows, not that it reads 0 rows.

## [1.0.0] - 2026-12-28

SQL Scratchpad is ready for a classroom: a university sample database with a tour, visual Explain, a schema diagram and exercise links that check themselves. Update both images together. An existing database volume gets the Campus dataset with one command, see [Self-hosting](https://github.com/hexawulf/sql-scratchpad/blob/main/docs/SELF-HOSTING.md#updating-an-existing-database-volume-campus-dataset).

### Added

- **Sample: Campus dataset and guided tour:** First visits open directly on a 5-table university database (`Departments`, `Lecturers`, `Courses`, `Students`, `Enrolments`; 1,000 students, 3,465 enrolments, 6 foreign keys) with a 4-step `tour.sql` script and a one-click **Run the first query** welcome button. Existing volumes can seed `tpl_sample_campus` live with `20-sample-campus.sh`; while absent, the app falls back to Library and detects Campus automatically.
- **Explain (`Plan` tab):** Visual execution plans via MariaDB `ANALYZE FORMAT=JSON` (for `SELECT` / `WITH … SELECT`) and non-mutating `EXPLAIN FORMAT=JSON` (for `INSERT` / `UPDATE` / `DELETE` / `REPLACE`), with row-count bars, full-scan index hints, before/after comparison on repeated runs, and raw JSON toggle.
- **Live Schema Diagram (`Diagram` tab):** Pure SVG crow's-foot entity-relationship diagram driven live from the workspace schema, with click/Enter relation highlighting, double-click table preview, screen-reader relation list, and keys-only compact mode above 60 tables.
- **Exercise links (`#q=2.…`):** Tick **Make this an exercise** in Share to send a task and a salted SHA-256 result fingerprint without putting your solution in the link. Students run queries locally in their browser and get immediate feedback, a changed-tables reminder, and a **Start again** button. Version 1 query links stay unchanged.
- **Readable results, cell viewer, and error hints:** Content-based column widths, keyboard cell navigation, double-click / Enter full-cell viewer with indented JSON and Copy, distinct `NULL` vs `empty` display, **Did you mean** suggestions with one-click editor replacement for errors 1146 and 1054, stripped internal `ws_…` prefixes in error text, and **Text size** (**Normal** 13 px, **Large** 16 px, **Presentation** 20 px) in Session settings.
- **Confirmation before deleting tables:** Reset DB, dataset switches, welcome buttons, and fresh imports ask first when you have changed the database, with **Export first**, **Delete and continue**, and **Cancel**.

### Changed

- **Classroom-ready per-network limits:** Raised per-IP caps so up to 40 students behind one campus NAT can share the server (`MAX_WORKSPACES_PER_IP=40`, `IMPORT_BYTE_BUDGET_PER_HOUR=150 MB`, and matching route rate limits) while keeping all global memory, storage, statement-time, and concurrency limits unchanged.
- **Database restart handling:** Connection drops or restarts now return `503 DB_RESTARTING` with `Retry-After: 3` and a clear message (noting unknown outcome if interrupted mid-statement) instead of `500`.
- **Calmer screen and toolbar:** Single-row desktop toolbar from 1024 px with a unified **File** menu, crisp 16 px SVG icons throughout, docked single-line status bar with expandable log drawer, cleaner row/time copy, and Mac `⌘` shortcut labels.

### Fixed

- An error message that appears while the page still loads stays on the screen.
- The overflow menu on a phone works with the keyboard while a query runs.

## [0.6.0] - 2026-12-27

Your database survives a reload, you can export it as a `.sql` file and share a query as a link. A second security audit closes several ways to stop the server. Update both images together: `0xwulf/sql-scratchpad-db` has new limits for memory and disk, and existing data stays.

### Added

- **Export .sql:** download the whole workspace as one file that loads here and in the `mariadb` client: tables with data, sequences, functions, procedures, views and triggers, without `DEFINER` clauses. A file that is not complete is never saved. The toolbar and the phone menu now have the groups Query and Database.
- **Share:** a link to your query, with your tables and data if you like. Everything is in the part of the link after `#`, which a browser never sends, so the server neither stores nor sees it. Opening a link first shows the complete SQL. Nothing runs until you press Run, and the app warns before your own database is replaced. A link has at most 8,000 characters.

### Fixed

- **A reload no longer deletes your database.** Tables, data, temporary tables, `@variables` and an open transaction are still there after F5, and closing one of two tabs no longer takes the database away from the other. Once the last page is gone, the workspace is dropped after a grace time of 2 minutes (`WORKSPACE_CLOSE_GRACE_MS`). A workspace that nobody has open also makes room when a visitor or the server is at its workspace limit.
- **An import no longer changes text that contains `DEFINER=…`.** The clause was also removed from string values, names and comments of views, triggers and routines.
- **The app stays inside its memory limit.** Node sized its heap by the memory of the host, so the 192 MB container could be killed under load. The image now starts Node with fixed heap limits.
- **The Session switches do what they show.** After Reset DB, ten idle minutes or in a new workspace, Safe Update Mode and the other switches were shown as set but were not. The server now applies them to every new database connection, and the app says when a new one has replaced the old: open transactions, temporary tables and `@variables` are gone then.
- **Large integers keep all their digits.** Values above 2^53 were rounded, for example `9007199254740993`. Sorting a result compares `BIGINT` and `DECIMAL` values by all digits too.
- **Binary values are shown as `0x…`** when they are not readable text, and `BIT` columns always.
- **A table preview or a History entry no longer replaces your query.** Previews share one tab of their own, until you edit it. A History entry opens in a new tab, unless the current one is empty or unchanged.
- **Each editor tab has its own undo history, selection and scroll position.** Undo could bring text from one tab into another.
- **Many visitors at once all get their table list.** A request waits up to 2 seconds for its turn, the browser asks again up to 3 times, and a list that could not be read is no longer shown as `Tables (0)`. A list that was read before a reset is not shown after it. Tables with system versioning are in the list.
- **Two windows keep each other's text.** The window that saved last replaced the tabs and the history of the other one. Now new, changed and closed tabs, the history, the settings, the dataset and the table list follow in all windows. If you type in the same tab in two windows, each text gets a tab of its own.
- **`CALL` shows the rows of a procedure.** It failed with an internal error message before. If a procedure returns more than one result, the first one is shown, with a note.
- The red error mark goes away when the statement works the next time.
- Labels for foreign keys, datasets and file sizes have enough contrast in both themes (WCAG 2.1 AA).
- Messages say "try again in 45 seconds" when it is less than a minute.
- **An import into a fresh workspace checks the script first.** A refused script emptied the database before.
- **More than eight open tabs keep their database.** Closing the newer ones could take it away from the oldest.
- **Leaving the page works in Firefox.** Its leave request was refused, so the database stayed for up to 2 hours.

### Security

These come from a second full audit of the code, the images and the release process.

- **Prepared scripts and large answers need much less time and memory.** Splitting a prepared script took minutes, a script that starts with `DELIMITER` was not counted before it was read, and warnings and column names did not count towards the 5 MB of an answer.
- **All answers of a visitor count together.** Many at the same time needed more memory than the app has. There is room for two large ones for each visitor and three on the server; a result that does not fit is cut off, as before with one over 5 MB. When large answers of others fill the server, small results still arrive, and a result without room gives a message instead of an empty table.
- **One visitor runs at most 4 queries at the same time.** More of them wait for up to 5 seconds. Twelve at once, each with rows of almost 5 MB, could stop the app.
- **A row above 5 MB is refused.** Before, one such query or export could stop the app. The session starts anew after it.
- **A database with about 10,000 columns or more has no table list.** The app says so instead of running out of memory. Queries, import and export still work.
- **One visitor can no longer block imports or exports for everybody.** An interrupted import gives its place back, a visitor has one export at a time, and whoever does not read large answers has to wait.
- **The list of refused statements reads quoted names and version comments like MariaDB does.** MariaDB's own rights stopped these statements before, too.
- **A shared query shows exactly what will run.** The preview has the real line ends, marks long gaps and invisible characters, and a second link cannot replace the first one just before you press Open.
- **Raised session buffers, `MEMORY` tables and temporary tables can no longer use up the memory or disk of the database.** The database image caps the buffers of a session, and temporary tables together have 512 MB. Every table is InnoDB now: a `CREATE TABLE` with another `ENGINE` works, but the table is InnoDB. The SQL mode `NO_ENGINE_SUBSTITUTION` is no longer on by default.
- Requests for pages and files have a limit of 600 per minute for each address.
- **Self-hosting:** the app does not start with a setting that would do the opposite of what it says, for example a `TRUST_PROXY` range that trusts everyone or an unknown value for `MAINTENANCE`. It logs a warning when it gets proxy headers from an address it does not trust.
- The image contains only the server: no test code, source maps or Yarn.
- **Release process:** all build helpers are pinned, new package versions wait two days, and CI starts the production compose file and checks the settings and rights of the database image. The documented command to check an image now names the release workflow too.

### Dependencies

- Runtime: `vue` 3.5.48, `@codemirror/view` 6.44.5, `@tanstack/vue-virtual` 3.14.4, `@fastify/rate-limit` 11.3.1. The rest are development tools, and pnpm 12.31.0.

## [0.5.3] - 2026-12-25

Dependency security release. No API or schema change. Both images are published as 0.5.3; `0xwulf/sql-scratchpad-db` is a rebuild of the same MariaDB 11.4.14 with a fresh OS-package layer.

### Security

- **`mysql2` 3.24.6 → 3.27.0:** fixes unsafe client-side escaping when a session uses the `NO_BACKSLASH_ESCAPES` SQL mode ([GHSA-f763-mv98-7rv9](https://github.com/advisories/GHSA-f763-mv98-7rv9)). No way to reach it was found in SQL Scratchpad: the app escapes values only on its own admin connection, where that mode is off (#40).

### Changed

- The exec and import engines share one check for a lost database connection (#39).

### Dependencies

- Runtime: `fastify` 5.12.10, `vue` 3.5.47, `@codemirror/view` 6.44.3, `sql-formatter` 15.10.1, `@tanstack/vue-virtual` 3.14.3. The rest are development tools and CI actions (#37, #40).

## [0.5.2] - 2026-12-10

Maintenance release. No API or schema change. Both images are published as 0.5.2; `0xwulf/sql-scratchpad-db` is a rebuild of the same MariaDB 11.4.14 with a fresh OS-package layer.

### Changed

- **Shared import size limit constant:** exported `MAX_IMPORT_BYTES` (6 MB) once from `web/src/utils/sql-file.ts` and imported it in both `web/src/App.vue` and `web/src/components/ImportModal.vue` so the read-ahead check and modal warning cannot drift (#34).

## [0.5.1] - 2026-12-08

Search and AI-agent release. No API or schema change. Both images are published as 0.5.1; `0xwulf/sql-scratchpad-db` is a rebuild of the same MariaDB 11.4.14 with a fresh OS-package layer.

### Added

- **`/llms.txt`** ([llmstxt.org](https://llmstxt.org) format): a short summary of SQL Scratchpad for AI search engines and agents, with links to the architecture, self-hosting, security policy and latest audit. It ships from `web/public` and is served as `text/plain` before the SPA fallback (#31).
- **Static intro and Open Graph tags:** `web/index.html` carries a static `h1` and intro for crawlers and Open Graph/Twitter tags for link previews (#27).

### Dependencies

- Dev only: `cross-spawn` 7.0.6 → 7.1.2 (#24).

## [0.5.0] - 2026-12-03

Feature + security release: a workspace ownership cookie that closes the deferred AUTHZ-001 finding, and a responsive mobile layout below 768 px.

### Security

- **Workspace ownership cookie (AUTHZ-001):** `POST /api/workspaces` now sets an `HttpOnly; SameSite=Strict; Path=/api/workspaces/<wsId>` cookie `sqlsp_ws` whose value is `base64url(HMAC-SHA256(key, wsId))` under a 32-byte key generated at app start and kept only in process memory (`Secure` is added over HTTPS; `Max-Age` is capped at the 12 h absolute workspace lifetime). A shared pre-handler verifies the cookie with a timing-safe compare on all seven workspace routes (`exec`, `import`, `reset`, `schema`, `kill`, `close`, `DELETE`); a missing, wrong, or another workspace's cookie returns exactly the same `404` as an unknown `wsId`, so a leaked `wsId` cannot be used to read, modify, reset or delete a workspace and reveals nothing about its existence. Each workspace has its own cookie, scoped to its own path, so a second tab with its own workspace never overwrites the first one's cookie; `close` and `DELETE` expire it (`Max-Age=0`). `/close` now relies on the cookie instead of the IP-hash owner check that broke roaming/mobile clients, and `DELETE` carries the same check, removing the asymmetry. No new secret, env file, compose or deploy step: a restart loses the in-memory key and also drops every workspace.

### Added

- **Mobile layout (below 768 px):** the toolbar collapses to one row (dataset picker, Run, Stmt, Stop) with a `⋯` overflow menu (`role="menu"`, arrow-key navigation, Esc to close, focus returning to the trigger) holding Format, Reset DB, Open, Import .sql…, Save, theme, Session and About. The schema tree moves out of the split view into a left drawer behind a `☰ Schema` button (85 vw overlay, focus trap, Esc/backdrop close, picking a table closes it). The editor, result grid and status log stack vertically, and the status log collapses to a one-line "Show log" toggle. No horizontal page scroll at 390 px. Desktop (≥ 768 px) is unchanged.

### Tests

- Unit and integration coverage for the ownership cookie (HMAC/timing-safe helpers, cookie attributes, and a per-route `404`-equality matrix against real MariaDB), an end-to-end cookie spec, and a 390 px Playwright spec for the mobile toolbar, overflow menu, schema drawer, status-log toggle and the absence of horizontal scroll, plus a guard that the mobile layer stays hidden on desktop.

## [0.4.1] - 2026-12-03

Maintenance release: dependency updates and one more export regression test.

### Changed

- Dependencies (Dependabot #19 and #11): vite 8.4.0, vue 3.5.46, sql-formatter 15.10.0,
  @codemirror/view 6.44.2, @codemirror/commands 6.11.2, @codemirror/search 6.7.3,
  @tanstack/vue-virtual 3.13.54, @fastify/rate-limit 11.3.0, typescript-eslint 8.74.0, vitest 5.1.2,
  @types/node 26.6.11, and @eslint/js 10.0.1 (matches eslint 10).

### Tests

- Regression test for CR, LF and CRLF line breaks in TSV and Markdown grid export (from #13). The fix
  itself shipped in 0.3.8 (WEB-004), so #13's code change was not needed.

## [0.4.0] - 2026-12-02

S+ release: Trivy-gated, attested images with SBOM and checksum assets, fresh OS packages in both images, WCAG 2.1 AA fixes, and live-MariaDB regression tests.

### Security

- **Fresh, scanned images:** both images run `apt-get upgrade` in a layer keyed to a per-release `APT_REFRESH` build argument, so OS fixes published after the base digest always ship. The app image no longer contains npm or corepack (the app never runs them; they carried 23 fixable HIGH findings in npm's bundled `tar`, `undici` and `brace-expansion`). The DB image replaces upstream `gosu`, a Go binary built with Go 1.24.6 (1 CRITICAL, 25 HIGH), with a small `setpriv` shim in `/usr/local/sbin/gosu`. Trivy (fixable CRITICAL/HIGH) on the linux/arm64 builds: app 29 → 0, db 26 → 0.
- **Base images:** `node:24-bookworm-slim` → `sha256:f3690d9d…`, `mariadb:11.4` → `sha256:221c31c8…` (MariaDB 11.4.14). CI integration and E2E services use the same MariaDB digest.
- **Live-MariaDB audit regressions:** `server/src/audit-regressions.int.test.ts` checks INJECTION-004, AUTHZ-004, AUTHZ-006, API-001 and LOGIC-002 against a real MariaDB 11.4 server instead of a mocked engine. Reverting any of those fixes makes the suite fail. See `docs/SECURITY-TESTS.md`.

### CI

- **Release gate and verifiable artifacts:** `release.yml` builds app and db for linux/amd64 and linux/arm64 in a credential-free `scan` job, runs Trivy (pinned by digest) on all four, uploads SARIF, and blocks the Docker Hub push on any fixable CRITICAL or HIGH. The `publish` job (`id-token` + `attestations: write` only) attests both pushed indexes with `actions/attest-build-provenance`. A new `release` job creates the GitHub release from this CHANGELOG with an SPDX SBOM per image and architecture and a `SHA256SUMS` file. `scripts/release-workflow.test.ts` pins this contract and runs in the CI security job. SELF-HOSTING explains how to verify a digest.

### Added

- **Read-only live smoke test:** `e2e/live-smoke.spec.ts` checks security headers, `/api/health`, `/api/datasets`, `robots.txt`, `sitemap.xml`, dotfile refusal, the rendered UI and the About attribution. It aborts every non-GET API call and every `/api/workspaces` call in the browser, so `pnpm test:e2e:live` is safe against https://sql-scratchpad.com. It also runs in the normal E2E suite.

### Changed

- **Neutral product wording:** the README, page description, About tagline, Docker Hub descriptions and image labels now say "desktop-style SQL playground" instead of borrowing the name of a third-party SQL editor.
- **Smaller first load:** the SQL formatter (MariaDB dialect) loads as its own 63 KB chunk the first time you press Format or `Ctrl+Shift+F`. The main JS chunk shrinks from 637 KB to 576 KB (gzip 208 KB → 191 KB). Formatting output is unchanged.

### Fixed

- **Accessibility (WCAG 2.1 AA):** axe-core reported 6–8 rule failures per view (light/dark, 1440/390 px); now 0. The SQL editor has an accessible name, the file-tab `tablist` holds only tabs, every schema-tree row is a `treeitem`, the hidden import input and the tab-rename input are labelled, the status log is a focusable, named region, and the resize splitters expose `aria-valuenow`/`min`/`max`. Light-mode accent text moves from `#0d9488` (3.7:1) to `#0f766e` (5.5:1), About links are underlined, and dark mode uses its own syntax colours (each ≥ 4.5:1) instead of a brightness filter.

## [0.3.9] - 2026-11-26

Hardening follow-ups to the 0.3.8 security release (#17).

### Security

- **Release pipeline:** images publish from a protected `release` environment that only `v*.*.*` tags can deploy to, and `v*` tags are protected by a ruleset. The third-party Docker Hub description action runs in its own job, away from the image push credentials. Every action must be SHA-pinned.
- **DB image:** the seed init script refuses a template that defines triggers. `scratchpad_admin` can no longer see template triggers, so clones would otherwise silently lack them. CI now uses the same grants as `db/init`.
- **Repository:** CODEOWNERS, required CI checks and code-owner review on `main`, Dependabot security updates, and private vulnerability reporting.

### Docs

- `deploy/docker-compose.yml` pins images by `tag@sha256` digest. SELF-HOSTING explains digest bumps and gives a one-time snippet that applies the 0.3.8 init hardening to an existing volume. SECURITY.md points reporters at private vulnerability reporting.

## [0.3.8] - 2026-11-26

Security release from the 2026-11-25 security swarm audit: 65 verified findings (0 critical, 5 high, 10 medium, 37 low, 13 info), 45 fixed in one atomic commit each. The full report is [docs/security/SECURITY_AUDIT_2026-11-25.md](docs/security/SECURITY_AUDIT_2026-11-25.md).

### Security

- **Query execution limits (high):** `/exec` enforces a wall-clock timeout (`EXEC_TIMEOUT_MS`) and a statement cap. Result rows stream from MariaDB and stop at `ROW_CAP` / `RESPONSE_CAP_BYTES` mid-stream, with `SESSION sql_select_limit` as a second guard. The janitor tears down workspaces past their absolute lifetime even when a session is busy.
- **ReDoS (high):** the dump-header, conditional-comment, `SONAME` and `DELIMITER` parsers scan linearly instead of using quadratic or cubic regexes. Custom delimiters are capped at 16 characters.
- **SQL denylist:** closes bypasses through backticks, `/*M!…*/` comments, dynamic SQL, `NO_BACKSLASH_ESCAPES`, advisory locks, global metadata queries and `DATA/INDEX DIRECTORY`.
- **Resource limits:** per-workspace storage cap on `/exec` and `/import` (`507 WORKSPACE_STORAGE_LIMIT`), synchronous capacity reservation before provisioning, bounded `/import` concurrency, bounded admin pool queue, single-flight `/schema`, pruned import byte budgets, and HTTP timeouts.
- **Web:** cross-site state-changing requests get `403 CROSS_SITE_FORBIDDEN` before rate limiting. A stricter CSP and security headers apply to every response, including API errors. `/api/health` and `/api/datasets` are rate-limited. TSV/Markdown/HTML exports neutralise formula prefixes and escape cells.
- **Logging:** privacy-safe audit events for denials, 403s, 429s and workspace lifecycle. Workspace ids and query strings are redacted, and mysql2 error fields are scrubbed.
- **Configuration:** the app refuses to start with a placeholder admin password or with `LOADTEST_ALLOW_IPS` in production.
- **Containers:** app code and assets are root-owned and read-only, `/tmp` is `noexec,nosuid,nodev`, and both services get `pids_limit`. The db image adds a `HEALTHCHECK`, `skip-symbolic-links` and a read-only `mysql-files-disabled`. On fresh volumes the init scripts drop remote `root@'%'`, remove `TRIGGER` on template schemas, and pass credentials through `MYSQL_PWD` and stdin.
- **Supply chain / CI:** digest-pinned Node base images that Dependabot tracks, pnpm pinned by SHA-512, `--ignore-scripts` installs, a new CI security job (`pnpm audit`, Trivy, hadolint, actionlint), job timeouts, and `release.yml` checks out the tagged SHA and verifies that it is on `main`.

### Fixed

- **Hung streaming statements:** a statement whose connection died mid-query (for example an import statement larger than `max_allowed_packet`) never finished, kept its `/import` slot and made later imports return 429. The streaming paths now fail the statement on a connection error or close.

### Added

- **Search crawler files and homepage metadata:** `web/public/robots.txt` allows crawling and points at `https://sql-scratchpad.com/sitemap.xml`. `web/public/sitemap.xml` lists `https://sql-scratchpad.com/`. The static server serves them as `text/plain` and `application/xml` instead of the SPA `index.html`. The homepage adds a canonical URL and a meta description.

## [0.3.7] - 2026-11-23

### Changed

- **0xWulf teal accent:** the accent palette and favicons move from blue to teal (`#14B8A6` dark / `#0D9488` light).
- **Toolbar layout:** the toolbar wraps on narrow screens instead of clipping. At 390 px, Format, Session and About were unreachable. The dataset picker shows only the title (`Sample: Library`). The **Transaction open** badge moves into the Query pane header, so opening a transaction no longer wraps the toolbar to a second row. **About** moves to the end of the toolbar.
- **Result grid:** numeric columns get less width and text columns more, so titles are no longer truncated next to wide id and year columns.
- **SQLite removed:** SQLite was never available, so every reference is gone. That covers the disabled engine picker, the About tagline and "Built with" (now "backed by MariaDB 11.4"), the shared `EngineId` type and `datasets.json` (`mariadb` only), and the docs. The CSP drops `script-src 'wasm-unsafe-eval'`. `pnpm seeds:verify` now checks MariaDB only, and the `sql.js` dev dependency is removed.
- **Exercises tab removed:** it was a "coming soon" placeholder with no feature behind it, so the sidebar now holds only the schema tree.
- **Schema tree:** the empty `Views (0)` branch is hidden.
- **Smaller bundle:** the SQL formatter bundles only the MariaDB dialect (JS 838 KB → 638 KB, gzip 265 KB → 208 KB). Formatting output is unchanged.

### Fixed

- **About dialog:** the dialog body was transparent because it used an undefined colour token, so the result grid showed through the text.
- **Font CSP errors:** the cyrillic-ext and vietnamese JetBrains Mono subsets were inlined as `data:` URIs, which the CSP (`default-src 'self'`) blocks. They now ship as font files.
- **Primary-button contrast:** button text now meets WCAG AA in both themes. Dark mode uses dark text on teal (5.8:1, and 9.8:1 on hover); white text was 2.5:1 and 1.5:1. Light mode fills buttons with `#0f766e` (5.5:1) instead of `#0d9488` (3.7:1).
- **Maintenance banner:** now uses the theme-aware danger colours instead of hard-coded light-mode reds.
- **Schema tree:** the PK/FK badges no longer use emoji, which showed as boxes without an emoji font. The expired-workspace notice's close button now has an accessible name.

### Removed

- The unused `autocannon`, `sql.js` and `@types/sql.js` dependencies, and the dead `web/src/index.ts`.

### CI

- CI now runs `pnpm format:check`. 17 files had drifted from Prettier style and are reformatted.

## [0.3.6] - 2026-11-22

### Changed

- **Dependency updates:** TypeScript 6.0, vitest 5.1, eslint 10, dotenv 18, @types/node 26, sql-formatter 15.9.1 (Dependabot #2–#5, #8, #9).

### Security

- **Dependabot alerts closed:** `glob` 13.0.7 → 14.0.6 and `minimatch` 10.2.6 → 11.0.9 via scoped pnpm overrides (`js-beautify>glob`, `editorconfig>minimatch` in `pnpm-workspace.yaml`); both come from the dev-only `@vue/test-utils` → `js-beautify` chain (#6). `pnpm audit`: no known vulnerabilities.

### CI

- **MariaDB stays on the 11.4 LTS line:** Dependabot ignores `mariadb` major and minor updates in `/db` (11.4 is supported until 2029); only 11.4.x patch and digest updates arrive (#7).

## [0.3.5] - 2026-11-20

### Added

- **Browser-tab and home-screen favicons:** added an original flat SVG favicon (`web/public/favicon.svg`, database cylinder with `>_` SQL prompt on the app's `#1d4ed8` accent tile for light/dark tab legibility), a 16×16 + 32×32 `favicon.ico`, a 180×180 `apple-touch-icon.png`, corresponding `<link>` and `<meta name="theme-color">` tags in `web/index.html`, and static-server route tests verifying `200` and exact `Content-Type` headers without SPA fallback.

## [0.3.4] - 2026-11-20

### Added

- **Query-only script detection in Import modal:** selecting or dropping a `.sql` file with no DDL/DML (only `SELECT`/`WITH…SELECT`/`SHOW`/`EXPLAIN`/`DESCRIBE` or comments) now shows a clear notice instead of blindly executing it, offering **Open in editor** (primary) and **Import anyway**.
- **Contextual `ER_NO_SUCH_TABLE` (1146) import hint:** failed imports hitting error 1146 now attach an optional `hint` on `ImportErrorDetail` naming the active workspace dataset, rendered in both the Messages panel and Status log, alongside an **Open in editor** button on failed import cards (≤ 256 KB).

### Fixed

- **Statement splitter comment/line attribution & UTF-8 BOM support:** `splitMariaDbStatements` now strips a leading UTF-8 BOM (fixing line-1 `DELIMITER` directives) and strips leading non-conditional comments (`--`, `#`, `/* … */`, while preserving executable `/*! … */` conditional comments) so echoed SQL text in Messages always starts on the reported `startLine` across LF and CRLF files.
- **6 MB import JSON-envelope headroom:** raised the Fastify JSON `bodyLimit` on `POST /api/workspaces/:wsId/import` to 7 MB while keeping the raw SQL limit at 6 MB (`413 PAYLOAD_TOO_LARGE`), so ~5.9 MB `.sql` scripts with heavy newline/quote escaping no longer fail with HTTP 413.
- **Messages panel mutual clearing:** running a query now clears any previous Import summary card, and importing a script clears previous Run statement cards so Messages reflects only the latest action.

## [0.3.3] - 2026-11-20

### Added

- **README badge header:** added shields.io badges for the live website (`sql-scratchpad.com`), source repository, GitHub release, MIT license, Docker Hub image version, and CI workflow status.
- **Published multi-arch Docker Hub images:** added `.github/workflows/release.yml` (gated on full CI including Playwright E2E via `workflow_call`) to build and publish `0xwulf/sql-scratchpad` and `0xwulf/sql-scratchpad-db` for `linux/amd64` and `linux/arm64` on `v*.*.*` tags with `X.Y.Z`, `X.Y`, and `latest` tags, OCI image labels, SBOM + `provenance: mode=max` attestations, and automated Docker Hub overview syncing (`README.md` and `docs/DOCKERHUB-DB.md`).
- **Build-from-source Compose variant:** added `deploy/docker-compose.build.yml` for contributors and operators who prefer building images locally.

### Changed

- **Self-hosting via `docker compose pull`:** switched `deploy/docker-compose.yml` and `docs/SELF-HOSTING.md` to pull pinned multi-arch images (`0xwulf/sql-scratchpad:0.3.3` and `0xwulf/sql-scratchpad-db:0.3.3`) by default, keeping all container hardening intact.
- **Cross-platform app `Dockerfile`:** moved `base`, `builder`, and `prod-deps` onto `$BUILDPLATFORM` (`FROM --platform=$BUILDPLATFORM`) so TypeScript, Vite, and pure-JS dependency installation run natively without QEMU while `runtime` stays target-arch native.

## [0.3.2] - 2026-11-20

### Security

- **Per-IP live-workspace cap (`MAX_WORKSPACES_PER_IP`):** raised default from `3` to `6` (env-configurable; global cap stays `50`) to accommodate multiple users behind shared IPv4 / CGNAT and campus/office NAT while keeping per-key usage bounded.
- **Workspace create rate limit (`POST /api/workspaces`):** raised from `10/h` to `20/h` per client key (preserving the ~3.3× ratio to the live workspace cap) so shared-IPv4/CGNAT reloads with `pagehide` teardown and the full default-cap E2E suite do not trip `RATE_LIMITED`.
- **Ownership-checked beacon close (`POST /api/workspaces/:wsId/close`):** shares `DELETE` teardown semantics and `60/min` per-key rate limit, and verifies caller IP-key ownership (`403 FORBIDDEN` for non-owners) because `navigator.sendBeacon` uses CORS simple requests.

### Added

- **Best-effort workspace release on `pagehide`:** browser tabs now send `navigator.sendBeacon` to `POST /api/workspaces/:wsId/close` on `pagehide` to free live workspace slots promptly.
- **Visible `429`/`503` error UX:** rate-limit and capacity responses from create, reset, exec, and import now render the server message plus `"try again in N minute(s)"` (computed from `Retry-After`) in a dismissible alert banner, the status log, and the schema tree pane (never silently falling back to `"No workspace connected."`).
- **E2E cap-limit regression test:** added an end-to-end Playwright test that fills the default per-IP live workspace cap and asserts the visible `429` banner, status log, and schema error.

### Fixed

- **Single-workspace reuse per browser tab:** serialized initial workspace bootstrap against user actions so picking **Sample: Library**, **Empty DB**, a dataset from the dropdown, or **Import (fresh)** always resets the active workspace (`POST /reset`) instead of creating extra workspaces; a new workspace is created only if none exists or the server returns `404`.
- **E2E workspace hygiene & CI reliability:** every Playwright test now cleans up its workspaces in `afterEach`, and E2E runs with `workers: 1` against the default cap.

### Changed

- **GitHub Actions:** updated `actions/checkout` and `actions/setup-node` from `v4` to `v7` to remove the Node 20 runtime deprecation warning.

## [0.3.1] - 2026-11-20

### Security

- **IPv6 prefix & mapped-IPv4 normalisation (`IPV6_PREFIX_BITS`, default `64`):** client addresses are now normalised before hashing for rate-limit buckets, import byte budgets, and per-key workspace ownership caps — IPv4 stays as-is, IPv4-mapped IPv6 (`::ffff:a.b.c.d`) unwraps to plain IPv4, and native IPv6 collapses to its configured prefix (`/64` by default).
- **Separated log and rate-limit hashing salts:** request logs retain the daily-rotated (UTC) in-memory random salt, while rate-limit and workspace-ownership keys now use a separate process-lifetime in-memory random salt (never rotated, never logged) so UTC midnight no longer resets per-key workspace caps or rate-limit buckets.
- **Additional route rate limits:** added per-key rate limits to `POST /api/workspaces/:wsId/reset` (`10/h`), `POST /api/workspaces/:wsId/sessions/:session/kill` (`60/min`), and `DELETE /api/workspaces/:wsId` (`60/min`), all returning `429` with `Retry-After`.
- **Static SPA handler defence-in-depth:** `registerStaticSpa` now refuses dotfiles/dot-directories and path traversal segments with HTTP `404` directly in the app, independent of reverse-proxy rules.

### Fixed

- **Session-lock-aware reset, delete, and janitor:** `resetWorkspace` and `deleteWorkspace` now acquire session locks before tearing down connections (sending `KILL QUERY` and waiting up to 10 s for clean release if a statement or import is running, with zero lock leaks on error/timeout paths). The background janitor now skips busy workspaces and sessions rather than tearing them down mid-request.

### Changed

- Lowered default `IMPORT_TIMEOUT_MS` from `90 s` (`90000`) to `75 s` (`75000`, configurable via env) to leave headroom under ~100 s upstream reverse-proxy/CDN timeouts.

## [0.3.0] - 2026-11-19

### Changed

- Renamed the project from SQLyard to **SQL Scratchpad** (`sql-scratchpad`, `sql-scratchpad.com`) to avoid confusion with an unrelated existing SQL brand.
- Renamed workspace package scope (`@sql-scratchpad/*`), Docker image and Compose project names (`sql-scratchpad`, `sql-scratchpad-db`), environment variable prefix (`SQLSCRATCHPAD_*`), MariaDB admin user (`scratchpad_admin`), and browser storage key (`sql-scratchpad:v1`).
- Raised MariaDB `max_connections` from `60` to `150`; tightened default workspace TTLs to **2 h** idle (`WORKSPACE_TTL_MS`) and **12 h** absolute max (`WORKSPACE_MAX_TTL_MS`), and idle pinned-session timeout to **10 min** (`SESSION_IDLE_TTL_MS`, rolling back open transactions).
- Updated global 50-workspace cap response to HTTP `503` (`"SQL Scratchpad is busy, try again in a few minutes"`).
- Hardened `TRUST_PROXY` parsing to accept explicit IP/CIDR entries only (ignoring all forwarded headers when empty).

### Added

- Per-IP live-workspace cap (`MAX_WORKSPACES_PER_IP`, default `3`; returns `429` with `Retry-After` and hint to close a workspace or wait) and `GET /api/workspaces/:wsId/schema` rate limit (`120/min`), with `Retry-After` on all `429` responses.
- Privacy-preserving daily-salted SHA-256 IP hashing (`IpHasher`) for request logs, rate-limit buckets, and workspace ownership tracking — raw client IPs are never logged or persisted.
- Maintenance kill switch (`MAINTENANCE=1`): returns HTTP `503` on all `/api/*` routes except `/api/health` (which reports `{"status":"maintenance"}`) while keeping the static UI up with a maintenance banner.
- Pre-flight denylist rules for `SET PASSWORD`, `CREATE FUNCTION ... SONAME`, and `BENCHMARK()`, plus atomic session acquisition mutex to prevent concurrent connection races.
- Automated hostile-SQL and abuse-resistance integration suite (`server/src/hostile.int.test.ts`, `server/src/hardening.test.ts`) and public test report ([docs/SECURITY-TESTS.md](docs/SECURITY-TESTS.md)).
- Link to sister project [py-scratchpad.com](https://py-scratchpad.com) in the About dialog.

## [0.2.0] - 2026-11-19

### Added

- Initial public open-source release with MariaDB 11.4 isolated workspaces, `sample-library` and `empty` datasets, `.sql` bulk import (up to 6 MB / 60,000 statements), and a Letos-style Vue 3 + CodeMirror 6 frontend.
