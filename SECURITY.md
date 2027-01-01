# Security Policy

## Supported Versions

| Version | Security fixes |
|---|---|
| Latest release | Yes |
| Older releases | No. Please update to the latest release. |

The public site always runs the latest release.

## Reporting a Vulnerability

If you discover a security issue in SQL Scratchpad, please report it privately through [GitHub private vulnerability reporting](https://github.com/hexawulf/sql-scratchpad/security/advisories/new) or email **dev@0xwulf.dev** with reproduction steps and impact details. Do not open a public issue. We will acknowledge reports promptly and coordinate a fix before disclosure.

---

## Threat Model & Controls

SQL Scratchpad executes **arbitrary user-supplied SQL** on a real MariaDB 11.4 server. The defense-in-depth controls below are designed around untrusted input:

| Threat | Control |
|---|---|
| Reading or modifying other workspaces or templates | Per-workspace database (`ws_<hex>`) and dedicated MariaDB user granted privileges on that database only. Templates (`tpl_*`) are readable only by `scratchpad_admin`. Integration tests assert cross-workspace and template access fail with MariaDB errno `1142`. |
| Hijacking a workspace from a leaked `wsId` (URL, HAR capture, screenshot, extension) | A per-workspace ownership cookie `sqlsp_ws` (`HttpOnly; SameSite=Strict; Path=/api/workspaces/<wsId>`, `Secure` over HTTPS), value `base64url(HMAC-SHA256(key, wsId))` under a 32-byte key held only in API process memory, is set on `POST /api/workspaces` and verified with a timing-safe compare on **all eight** workspace routes (`exec`, `import`, `export`, `reset`, `schema`, `kill`, `close`, `DELETE`). A missing, wrong, or another workspace's cookie returns the same `404` as an unknown `wsId` (no existence oracle). The cookie is `wsId`-bound, not IP-bound, so roaming/mobile clients keep working; a restart loses the in-memory key and also drops every workspace, so no stale cookie can unlock one. |
| Reading or writing host files (`LOAD DATA`, `INTO OUTFILE`) | `FILE` privilege is never granted, `local_infile = 0`, `secure_file_priv` points to an empty directory that belongs to root and that nobody can write to, and a pre-flight denylist rejects file/admin statements cleanly. |
| CPU exhaustion (slow queries, recursive CTEs) | `MAX_STATEMENT_TIME = 5` on every workspace account and session. A visitor can change that value for the own session, so the app also ends whatever still runs 30 s after the start of a batch (75 s for an import). Also `max_recursive_iterations = 1000`, `KILL QUERY` endpoint, container CPU cap (`cpus: 1.5`), and per-IP rate limits. |
| Memory exhaustion | Tuned MariaDB buffer settings (`innodb_buffer_pool_size = 96M`, `performance_schema = OFF`), at most 40 MB for most of the memory of one session (`max_session_mem_used`), container `mem_limit` (`512m` DB / `192m` app), 1,000-row result cap, 5 MB response cap, a limit for all unread answers of a visitor together, and a size check before the table list is read. |
| Disk exhaustion | Janitor checks `SUM(data_length + index_length)` per workspace every 5 min and resets workspaces over **50 MB**. Total workspace storage budget (1 GB) refuses new workspaces with HTTP `503`. |
| Bulk import abuse | Route-only 6 MB body limit (`/exec` stays at 256 KB), 60,000 statement cap, **75 s** wall-clock cap (`IMPORT_TIMEOUT_MS`, leaving margin under ~100 s CDN/proxy timeouts), per-key rate limit (200 imports/hour) plus a rolling 150 MB/hour byte budget (`429` with `Retry-After`). Imports always run on the workspace user, never the admin account. |
| Export abuse | `GET …/export` needs the ownership cookie and runs as the workspace user on a connection of its own, never as the admin. One export per workspace and two on the server at a time, 200 per hour, 75 s in total (`EXPORT_TIMEOUT_MS`). Rows are read in batches of about 512 KB, so memory stays bounded and a slow reader cannot hold a query open. Reset, delete and a cancelled download end it at once. Logs have only sizes and counts. |
| Harmful share and exercise links | The content is in the URL fragment, which browsers do not send, so no server or log has it, and it is removed from the address bar after reading. Version 1 query links and version 2 exercise links are both treated as untrusted input (also when reloaded from `localStorage`): at most 8,000 characters and 1 MB unpacked (the reader stops there), a fixed set of fields and types, a known version and dataset. The dialog and exercise bar show title, task, column names, and SQL as text nodes only, with invisible and direction-changing characters made visible. Nothing runs until the visitor presses Run. For exercise links, the lecturer's solution never enters the link and neither the task nor the student's verdict leaves the browser. Tables of the sender load only after **Open**, through the normal import, with its denylist and limits, as the visitor's own database user, and with a warning before a database is replaced. |
| Workspace flooding & abuse | Global cap of **50** live workspaces (`503` "SQL Scratchpad is busy, try again in a few minutes"), per-key cap of **40** live workspaces (`MAX_WORKSPACES_PER_IP`, default `40`, env-configurable — sized so a full classroom behind one campus NAT works without extra setup while keeping server-wide caps in place; returns `429` with `Retry-After`), **2 h** idle TTL / **12 h** absolute max lifetime, **2 min** after the last page was closed (`WORKSPACE_CLOSE_GRACE_MS`), and at a cap the workspace that was left first makes room, **10 min** idle pinned-session timeout (open transactions rolled back), `max_connections = 165`, and per-key rate limits (create `200/h`, reset `200/h`, exec `600/min`, import `200/h` + `150 MB/h`, export `200/h`, schema `1,200/min`, health/datasets/kill/close/delete `600/min`, static pages `6,000/min`, all returning `429` with `Retry-After`). Client addresses are normalised before hashing: IPv4 as-is, IPv4-mapped IPv6 (`::ffff:a.b.c.d`) unwrapped to IPv4, native IPv6 collapsed to `/64` (`IPV6_PREFIX_BITS`). |
| Proxy & IP spoofing | Fastify `trustProxy` trusts **only** explicit IP/CIDR entries in `TRUST_PROXY` (invalid/boolean values are rejected at startup). When `TRUST_PROXY` is empty, `X-Forwarded-*` headers are ignored completely. |
| Static file exposure | Static SPA handler refuses dotfiles/dot-directories and path traversal segments with HTTP `404` directly inside the application, independent of reverse-proxy rules. |
| Credential, SQL, and IP leakage | Split least-privilege env files (`MARIADB_ROOT_PASSWORD` is never passed to the app container). Workspace passwords live in API memory only. Pino log redaction strips SQL and password fields; SQL is logged only as byte length + truncated SHA-256. Client IPs are never stored or logged in plaintext — request logs use a 16-hex truncated SHA-256 hash with a daily-rotated (UTC) in-memory salt, while the keys for rate limits and for the number of workspaces per address use a separate process-lifetime in-memory random salt (never rotated, never logged). |
| Emergency kill switch | Setting `MAINTENANCE=1` makes every `/api/*` route except `/api/health` return HTTP `503` while `/api/health` reports `{"status":"maintenance"}` and the static UI shows a maintenance banner. |
| Network exposure | MariaDB runs on an `internal: true` Docker network with no host port mapping. The app binds `127.0.0.1:5050` by default and serves same-origin only. |
| XSS via query results | The result grid and modals render text nodes only (no `v-html`). Strict CSP (`default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; object-src 'none'; frame-ancestors 'none'`), `X-Content-Type-Options: nosniff`, and `Referrer-Policy: no-referrer`. |
| Container hardening | Non-root runtime user (`USER node`), `read_only: true` root filesystem with `/tmp` tmpfs, `cap_drop: [ALL]`, `security_opt: [no-new-privileges:true]`, and base images pinned by multi-arch OCI digest. |

## Security Test Results

Automated hostile-SQL and abuse-resistance tests run in CI against real MariaDB 11.4. See [docs/SECURITY-TESTS.md](docs/SECURITY-TESTS.md) for the full corpus and verification results.

## Audits

The latest audit is [docs/security/SECURITY_AUDIT_2027-01-01.md](docs/security/SECURITY_AUDIT_2027-01-01.md).
