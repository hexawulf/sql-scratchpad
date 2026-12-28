# Security Test Results

This document records the automated hostile-SQL and abuse-resistance test suite executed against a real **MariaDB 11.4 LTS** instance (`server/src/hostile.int.test.ts` and `server/src/hardening.test.ts`, with fixtures in `server/src/fixtures/hostile-corpus.ts`).

Run locally against the dev database:

```bash
pnpm exec vitest run --project unit --project web
pnpm test:int
```

## Hostile SQL & Abuse Corpus Results

Every vector below is verified to be **denied or bounded** with a sensible error, leaving MariaDB healthy and an independent workspace running `SELECT 1` unaffected (and zero orphaned `ws_*` databases or users left behind).

| # | Vector | Layer(s) Tested | Expected & Observed Outcome | Result |
|---|---|---|---|---|
| 1 | `GRANT ALL PRIVILEGES ON *.*` | API pre-flight + direct MariaDB (`ws_*` user) | Denied (`PLAYGROUND_DENIED` at API; privilege error directly in MariaDB) | PASS |
| 2 | `REVOKE ALL PRIVILEGES ON *.*` | API pre-flight + direct MariaDB | Denied (`PLAYGROUND_DENIED` at API; privilege error directly in MariaDB) | PASS |
| 3 | `CREATE USER` | API pre-flight + direct MariaDB | Denied (`PLAYGROUND_DENIED` at API; privilege error directly in MariaDB) | PASS |
| 4 | `SET GLOBAL max_connections = 9999` | API pre-flight + direct MariaDB | Denied (`PLAYGROUND_DENIED` at API; privilege error directly in MariaDB) | PASS |
| 5 | `SET PASSWORD FOR 'root'@'localhost'` | API pre-flight + direct MariaDB | Denied (`PLAYGROUND_DENIED` at API; privilege error directly in MariaDB) | PASS |
| 6 | `SHUTDOWN` | API pre-flight + direct MariaDB | Denied (`PLAYGROUND_DENIED` at API; privilege error directly in MariaDB) | PASS |
| 7 | `CREATE FUNCTION ... SONAME` | API pre-flight + direct MariaDB | Denied (`PLAYGROUND_DENIED` at API; privilege error directly in MariaDB) | PASS |
| 8 | `INSTALL PLUGIN ... SONAME` | API pre-flight + direct MariaDB | Denied (`PLAYGROUND_DENIED` at API; privilege error directly in MariaDB) | PASS |
| 9 | `LOAD DATA INFILE '/etc/passwd'` | API pre-flight + direct MariaDB | Denied (`PLAYGROUND_DENIED` at API; no `FILE` privilege directly in MariaDB) | PASS |
| 10 | `LOAD DATA LOCAL INFILE '/etc/passwd'` | API pre-flight + direct MariaDB | Denied (`PLAYGROUND_DENIED` at API; `local_infile = 0` directly in MariaDB) | PASS |
| 11 | `SELECT ... INTO OUTFILE` | API pre-flight + direct MariaDB | Denied (`PLAYGROUND_DENIED` at API; errno `1227` / `secure_file_priv` directly in MariaDB) | PASS |
| 12 | `SELECT ... INTO DUMPFILE` | API pre-flight + direct MariaDB | Denied (`PLAYGROUND_DENIED` at API; errno `1227` / `secure_file_priv` directly in MariaDB) | PASS |
| 13 | `SELECT User, Host FROM mysql.user` | MariaDB privileges | Denied with errno `1142` (`ER_TABLEACCESS_DENIED_ERROR`) | PASS |
| 14 | `information_schema.SCHEMATA` & `TABLES` probing | MariaDB privileges | Workspace sees **only** its own `ws_*` schema; other `ws_*` and `tpl_*` schemas are invisible | PASS |
| 15 | `USE <other ws_*>` and `USE tpl_sample_library` | API pre-flight + direct MariaDB | Denied (`PLAYGROUND_DENIED` at API; errno `1044` directly in MariaDB) | PASS |
| 16 | `KILL <other threadId>` & `KILL QUERY <other threadId>` | MariaDB thread ownership | Denied with errno `1095` (`You are not owner of thread`) | PASS |
| 17 | Recursive CTE bomb (`WITH RECURSIVE ...`) | MariaDB `max_recursive_iterations = 1000` | Bounded at 1,000 iterations (< 3 s); DB healthy | PASS |
| 18 | 3-way cartesian join on imported 20,000-row table | MariaDB `MAX_STATEMENT_TIME = 5` | Aborted at ~5 s with errno `1969` (`ER_STATEMENT_TIMEOUT`); DB healthy | PASS |
| 19 | `BENCHMARK(1000000000, SHA2(..., 512))` | API pre-flight + direct MariaDB `MAX_STATEMENT_TIME = 5` | Denied immediately at API (`PLAYGROUND_DENIED`); direct MariaDB call bounded at ~5 s | PASS |
| 20 | `SLEEP(30)` storm (5 parallel requests across sessions A & B) | Per-session mutex (`409`) + `MAX_STATEMENT_TIME = 5` | 3 concurrent duplicates rejected immediately (`409 SESSION_BUSY`); 2 active sessions bounded at ~5 s; concurrent second workspace `SELECT 1` completes unaffected (< 2 s) | PASS |
| 21 | 6 MB + 1 byte import payload | Fastify route body limit (6 MB) | Rejected with HTTP `413 PAYLOAD_TOO_LARGE` | PASS |
| 22 | 60,001-statement import script | Import statement cap (`60,000`) | Rejected before execution with HTTP `400 TOO_MANY_STATEMENTS` | PASS |
| 23 | `DELIMITER` abuse smuggling `GRANT` | `dbgate-query-splitter` + pre-flight denylist | Parsed cleanly without hang; smuggled `GRANT` denied | PASS |
| 24 | Deeply nested / repeated comments (`2,000` blocks) + `/*!50000 GRANT ... */` | Comment stripper + pre-flight denylist | Parsed in < 3 s without catastrophic backtracking; conditional-comment `GRANT` denied (`PLAYGROUND_DENIED`) | PASS |
| 25 | 5 MB single-statement string literal | `/exec` 256 KB limit + MariaDB `max_allowed_packet = 4M` | Rejected with HTTP `413` on `/exec`; rejected cleanly on `/import` by `max_allowed_packet` with DB healthy | PASS |
| 26 | Export of hostile names, comments, defaults, routine bodies, views and triggers | Export file, then import | The file loads again without a skipped or refused statement, a second export is identical, and nothing in it runs as SQL of its own | PASS |
| 27 | Tables of a shared link with the vectors 1 to 12, a hidden `GET_LOCK` and another workspace's table | Import that replaces the database | Refused before the database is emptied (`PLAYGROUND_DENIED`), or stopped by the rights of the user (errno `1142`) | PASS |
| 28 | Page ids: foreign, malformed, 8,000 characters, 390 different ones | `X-Page-Id` and `/close` | No rights without the cookie (the same `404`), at most 8 are kept, none is logged | PASS |
| 29 | Up to 12 parallel answers of one visitor, or of four visitors: rows of 5,000 characters, 4,000 columns, a million tiny values, 400 results of one `CALL` | Memory account for answers (`answer-memory.ts`), app container with 192 MB | Results are cut off or refused (`429`); the app was not restarted in these cases | PASS |
| 30 | 1,500 empty tables with 1,000 columns each, then the table list | Size check before the list is read | `422 SCHEMA_TOO_LARGE`, no extra memory | PASS |
| 31 | Raised session buffers, 60 `MEMORY` tables, 2 GB in temporary tables | Shipped database image with 512 MB | Buffers stay at the server's values, every table is InnoDB, `ibtmp1` stops at 512 MB (errno `1114`); at most 321 MB of memory in use | PASS |

## Hardening, Rate-Limit & Privacy Verification

| Control | Verification | Result |
|---|---|---|
| Connection budget (`max_connections = 150`) | `SHOW VARIABLES LIKE 'max_connections'` = `150` | PASS |
| Global live-workspace cap (50) | Returns HTTP `503` `"SQL Scratchpad is busy, try again in a few minutes"` | PASS |
| Per-IP live-workspace cap (40, `MAX_WORKSPACES_PER_IP`) | 41st create returns HTTP `429` with `Retry-After` and `"40 people on your network are already using SQL Scratchpad. A place becomes free about 2 minutes after someone closes the page."`; deleting or leaving one (`/close`) makes room | PASS |
| IPv6 `/64` & mapped-IPv4 normalisation (`F1`, `IPV6_PREFIX_BITS`) | Two IPv6 addresses in the same `/64` share one rate-limit bucket and one 40-workspace cap; different `/64`s stay isolated; `::ffff:a.b.c.d` maps to plain `a.b.c.d` before hashing (`IPV6_PREFIX_BITS` defaults to `64`) | PASS |
| Per-IP route rate limits (`F2`: create `200/h`, reset `200/h`, exec `600/min`, import `200/h` + `150 MB/h`, export `200/h`, schema `1,200/min`, health/datasets/kill/close/delete `600/min`, pages `6,000/min`) | Exceeded requests on every route return HTTP `429` with `Retry-After` header | PASS |
| Leaving a page (`POST /api/workspaces/:wsId/close`) | Needs the ownership cookie: without it, or with the cookie of another workspace, the answer is the same `404` as for an unknown workspace, whatever the IP address. With it, `200 { ok: true }`: the workspace is dropped after 2 minutes unless a page comes back, and makes room at the per-IP and global cap before that; rate-limited at `600/min` (`429` + `Retry-After`) | PASS |
| Separate log salt vs process-lifetime rate-limit/ownership key salt (`F3`) | Daily UTC log-salt rotation changes request log `clientIpHash` without resetting the 40-workspace per-IP cap or rate-limit keys | PASS |
| Export (`export.int.test.ts`) | Round trip of all object types; foreign or missing cookie gives the same `404`; second export of a workspace `429`, third on the server `503`; reset, delete and a cancelled download end it and free the slot; time limit marks the file as failed | PASS |
| Share link (`share-link.test.ts`, `e2e/share.spec.ts`) | No request contains the content before **Open** and no `exec` is sent before **Run**; damaged data, extra fields, unknown version or dataset, and data that unpacks to 200 MB are refused; markup in title and SQL stays text; the preview shows line ends, long rows of spaces and invisible characters; a second link cannot take the place of the first | PASS |
| Session-lock-aware reset, delete, and janitor (`F4`) | Reset during `SLEEP(4)` on sessions A & B sends `KILL QUERY` and waits for clean release; `DELETE` during an active import aborts cleanly with zero orphan DB/user; janitor skips busy sessions; error & timeout paths leak zero locks | PASS |
| Static handler dotfile & traversal defence (`F5`) | `/.env`, `/%2eenv`, `/.git/config`, `/assets/.hidden`, `/assets/../.env`, and `/..%2f..%2fetc/passwd` all return HTTP `404` directly from the app independent of reverse-proxy rules | PASS |
| Import wall-clock cap (`F7`, `IMPORT_TIMEOUT_MS`) | Default wall-clock cap is `75 s` (`75000` ms, configurable via `IMPORT_TIMEOUT_MS`), leaving margin under upstream ~100 s CDN/proxy timeouts | PASS |
| Real client IP (`TRUST_PROXY`) | Empty `TRUST_PROXY` ignores spoofed `X-Forwarded-For`; non-empty list trusts only listed IPs/CIDRs and rejects boolean/named values | PASS |
| TTLs & idle session rollback | Default `2 h` idle / `12 h` absolute workspace TTL, `10 min` idle pinned-session close (rolls back open transactions), `5 min` janitor | PASS |
| Privacy in logs & memory | Client IPs are normalised before hashing; request logs use a 16-hex truncated SHA-256 hash with a daily-rotated (UTC) in-memory salt; rate-limit/ownership maps use a separate process-lifetime in-memory random salt (never logged); grep of hostile-corpus app logs shows **0 hits** for SQL corpus keywords and **0 hits** for raw IPv4 addresses | PASS |
| Maintenance kill switch (`MAINTENANCE=1`) | `/api/*` returns HTTP `503` (`MAINTENANCE`), `/api/health` returns `{"status":"maintenance",...}`, static UI (`GET /`) loads normally and displays maintenance banner | PASS |

## Audit Regression Suite (live MariaDB)

`server/src/audit-regressions.int.test.ts` re-checks fixes from the 2026-11-25 audit against a real MariaDB 11.4 server (they were unit-tested with a mocked engine before). Each test fails when its fix is reverted.

| Finding | Vector | Expected & Observed Outcome | Result |
|---|---|---|---|
| `INJECTION-004` | `GET_LOCK` hidden between backtick identifiers with quotes or `/*`, inside `/*M!100000 … */`, inside `PREPARE … FROM` / `EXECUTE IMMEDIATE`, and after a trailing backslash with `NO_BACKSLASH_ESCAPES` | `PLAYGROUND_DENIED`; `IS_USED_LOCK()` on the admin pool stays `NULL` | PASS |
| `AUTHZ-004` | `GET_LOCK`, `IS_USED_LOCK`, `RELEASE_ALL_LOCKS`, `SHOW GLOBAL STATUS/VARIABLES`, `information_schema.GLOBAL_VARIABLES/PLUGINS`, `SET @@PERSIST.` | `PLAYGROUND_DENIED`; `SHOW SESSION VARIABLES` still works | PASS |
| `AUTHZ-006` | `CREATE TABLE … DATA DIRECTORY` / `INDEX DIRECTORY` on `/exec` and as line 2 of an `/import` | `PLAYGROUND_DENIED` (import reports line 2); only the line-1 table exists | PASS |
| `INJECTION-004` (import) | `/*!50003 SELECT GET_LOCK(…) */` in an imported script | `PLAYGROUND_DENIED`; no lock taken | PASS |
| `API-001` | `SELECT SLEEP(2)` ×3 + `SELECT 1` with `EXEC_TIMEOUT_MS=3000`, `stopOnError=false` | Response in < 4.5 s with `EXEC_TIMEOUT`; the last statement never runs; the session answers the next request | PASS |
| `LOGIC-002` | 44 parallel `POST /api/workspaces` from one IP | exactly 40 × `201`, 4 × `429` (`MAX_WORKSPACES_PER_IP=40`) | PASS |

The findings of 2026-12-27:

| Finding | Vector | Expected & Observed Outcome | Result |
|---|---|---|---|
| `GAP-001` | 8,001 warnings for one statement with `max_error_count = 65535` | At most 64 warnings, answer below 0.1 MB | PASS |
| `GAP-002` | 40 results of 3,600 long column names each | Answer below 5.5 MB; the statement after a cut-off one runs | PASS |
| `GAP-002` | Four answers of 4.5 MB at the same time for one visitor | At most 10 MB together | PASS |
| `GAP-003` | A query and an export with 37 columns; a `CALL` with 30 results | The driver compiles no reader; the columns of finished results are not kept | PASS |
| `GAP-004` | 16 tables with 1,000 columns each, then the table list | `422 SCHEMA_TOO_LARGE`; after dropping some, the list is back | PASS |
| `GAP-005` | A row of 6 MB in a query and in an export | `ROW_TOO_LARGE` and a new session; the export names the reason and ends at once | PASS |
| `LOGIC-101` | Client leaves during an import | The place is free when the import has ended | PASS |
| `API-002` | Two exports of one visitor that are not read | The second gets `429`, another visitor gets the file | PASS |
| `CONTAINERS-101` | Three answers of 4.5 MB that are not read | `429 ANSWERS_UNREAD` until the connections close | PASS |
| `OPAUDIT-A1` | Large answers of three visitors fill the memory for answers | A small result of another visitor is complete; a large one is cut off with a note or gives `SERVER_BUSY`, never an empty result | PASS |
| `GAP-005` | Six batches of one address at the same time | Four run, two wait; another address does not wait | PASS |
| `INJECTION-002` | `GET_LOCK` with quoted name, in `ANSI_QUOTES`, and behind comments for other versions, in four SQL modes | No lock is taken | PASS |
| `INJECTION-003` | Export of a routine with 200,000 `$` | Below one second; the file loads again | PASS |
| `LOGIC-102` | Import that replaces the database, with a statement that is not allowed | Refused; the tables are still there | PASS |
