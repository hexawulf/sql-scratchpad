# SQL Scratchpad Architecture

## Overview

SQL Scratchpad is a TypeScript monorepo (`pnpm` workspaces) with three packages and a dedicated MariaDB 11.4 database image:

| Directory | Role |
|---|---|
| `shared/` | Engine-agnostic TypeScript contracts (`ExecRequest`, `ExecResponse`, `ImportRequest`, `ImportResponse`, `SchemaTree`, `DatasetMeta`). |
| `server/` | Fastify 5 HTTP API, static SPA server, workspace manager, execution engine, SQL import and export engines, schema introspector, and janitor. |
| `web/` | Vue 3 + Vite + CodeMirror 6 frontend SPA with virtualized result grid, schema tree, import and share dialogs, and `localStorage` state persistence. |
| `db/` | MariaDB 11.4 LTS Dockerfile, conservative memory/safety configuration (`db/conf.d/sql-scratchpad.cnf`), and init scripts (`00-admin-user.sh`, `10-sample-library.sh`, `20-sample-campus.sh`). |
| `seeds/` | Sample datasets (`sample-library.sql`, `sample-campus.sql`) in plain standard SQL, checked on MariaDB 11.4 by `pnpm seeds:verify`. |

```mermaid
flowchart LR
    subgraph Browser
        UI[Vue 3 SPA<br/>CodeMirror 6 · Grid · Tree]
        LS[(localStorage<br/>tabs · history · wsId)]
        UI <--> LS
    end

    subgraph Containers [Docker Compose]
        API[sql-scratchpad app<br/>Fastify 5 · static SPA<br/>127.0.0.1:5050]
        DB[(sql-scratchpad-db<br/>MariaDB 11.4<br/>internal network only)]
        API -- admin pool<br/>provision · janitor --> DB
        API -- pinned per-workspace<br/>connections A/B --> DB
    end

    UI -- HTTP/HTTPS JSON --> API
```

## Workspace Isolation

SQL Scratchpad relies on MariaDB's own privilege system rather than regex sandboxing:

1. Creating a workspace provisions a fresh database (`ws_<12 hex>`) and a dedicated database user with a 32-byte random password kept only in API process memory.
2. The workspace user receives table/view/trigger/routine privileges **only** on its own `ws_<hex>.*` schema — never global privileges (`FILE`, `SUPER`, `PROCESS`, `CREATE USER`, `GRANT OPTION`, or access to `tpl_*` templates or other `ws_*` workspaces).
3. Resource limits are attached directly to the MariaDB account: `MAX_USER_CONNECTIONS 3`, `MAX_QUERIES_PER_HOUR 100000`, `MAX_UPDATES_PER_HOUR 100000`, `MAX_STATEMENT_TIME 5`.
4. If the API restarts, in-memory workspace credentials are lost and the janitor drops orphaned `ws_*` databases and users on startup; the browser automatically provisions a fresh workspace on the next 404.

### Reloads and Closed Tabs

The browser cannot say whether a page is being closed or reloaded, so leaving never deletes a workspace at once:

1. Every page load makes a random page id (32 hex digits) and sends it as `x-page-id` with each request. The server keeps the last 8 ids per workspace. A page id is no credential; it only counts open pages.
2. On `pagehide` the page sends a beacon to `/close` with its page id. When no page is left, the lifetime shrinks to `WORKSPACE_CLOSE_GRACE_MS` (**2 min**), and a timer drops the database and user when it ends.
3. Any later request with the ownership cookie restores the normal lifetime. The absolute lifetime stays as it is.
4. When a visitor or the server is at the workspace limit, the workspace that was left first makes room. A workspace with an open page is never taken.
5. `GET …/schema` also reports `txOpen`, so a reloaded page can show that a transaction is still open.

### Workspace Ownership Cookie

Knowing a `wsId` is not enough to use a workspace. On `POST /api/workspaces` the server sets an `HttpOnly; SameSite=Strict; Path=/api/workspaces/<wsId>` cookie named `sqlsp_ws` whose value is `base64url(HMAC-SHA256(key, wsId))`. The HMAC key is 32 random bytes generated at app start and kept only in API process memory (no env var, no file) — the same memory the workspace registry lives in, so a restart invalidates every cookie and drops every workspace together. The cookie carries `Secure` when the request is HTTPS (via `req.protocol` behind `TRUST_PROXY`) and a `Max-Age` capped at the workspace's absolute lifetime. Each workspace has its own cookie, scoped to its own path, so a second tab with its own workspace never overwrites the first one's cookie; `DELETE` expires it (`Max-Age=0`), `close` does not, because a reload needs it again.

A single pre-handler verifies the cookie with a timing-safe compare on all eight `:wsId` routes (`exec`, `import`, `export`, `reset`, `schema`, `kill`, `close`, `DELETE`). A missing, wrong, or another workspace's cookie returns exactly the same `404 WORKSPACE_NOT_FOUND` as an unknown `wsId`, so a leaked `wsId` reveals nothing. Because the cookie binds to the `wsId` rather than the client IP, a phone that changes networks keeps its workspace; the browser falls back to creating a new workspace on any `404`, the same path it already uses for an expired one.

## Dataset Cloning

Template databases (`tpl_*`) are seeded once during container initialization. Cloning a template into a workspace uses:

1. Topological sort of tables from `information_schema.REFERENTIAL_CONSTRAINTS`.
2. `SET FOREIGN_KEY_CHECKS = 0`.
3. `SHOW CREATE TABLE` executed inside the destination workspace, followed by `INSERT INTO ws_x.t SELECT * FROM tpl_y.t`.
4. `SHOW CREATE VIEW` / `SHOW CREATE TRIGGER` rewritten without `DEFINER=` and created as the workspace user.
5. `SET FOREIGN_KEY_CHECKS = 1`.

`CREATE TABLE ... LIKE` is **never** used because MariaDB/MySQL drops foreign key constraints when cloning tables with `LIKE`.

## Execution and Import Engines

Every table is InnoDB: the database image changes any other `ENGINE` in a `CREATE TABLE` (`enforce_storage_engine`), because nothing limits the memory of `MEMORY` tables.

- **Pinned sessions (`A` and `B`):** each workspace maintains dedicated `mysql2/promise` connections as user `ws_<hex>` so `START TRANSACTION`, `SET SESSION`, temporary tables, and `@variables` persist across clicks. A per-session mutex returns `409 SESSION_BUSY` on concurrent execution.
- **Statement splitting:** `dbgate-query-splitter` splits scripts with MySQL `DELIMITER` support and preserves 1-based start lines for editor error highlighting.
- **Warnings:** statements reporting `warningStatus > 0` run `SHOW WARNINGS` so silent type conversions and notes are surfaced in the status log and Messages pane.
- **Import (`POST /api/workspaces/:wsId/import`):**
  - Separate 6 MB body limit (while `/exec` stays at 256 KB), 60,000 statement cap, and 75 s wall-clock cap (`IMPORT_TIMEOUT_MS`).
  - Runs strictly on the workspace's own user connection — never the admin pool.
  - Refuses `mode: "append"` with `409 TRANSACTION_OPEN` if `@@in_transaction = 1`, and restores `@@autocommit` to its prior value in `finally`.
  - Selectively skips dump-level statements (`CREATE DATABASE`, `USE`, `DROP DATABASE`, `SET GLOBAL`, `LOCK/UNLOCK TABLES`, and session/charset `/*!40101 SET … */` / `DISABLE KEYS` conditional headers) while executing real conditional-comment DDL (`/*!50001 CREATE … VIEW */`, `/*!50003 CREATE TRIGGER */`).
  - Strips `DEFINER=<user>@<host>` and `SQL SECURITY DEFINER` on `CREATE VIEW/TRIGGER/PROCEDURE/FUNCTION/EVENT` and lists skipped and rewritten statements separately in the response summary.

## API Summary

| Method & Path | Limit | Purpose |
|---|---|---|
| `GET /api/health` | 600/min per key (loopback exempt) | Health check (`{"status":"ok"\|"degraded"\|"maintenance","db":"ok"\|"error","version":...}`) |
| `GET /api/datasets` | 600/min per key | Available built-in datasets |
| `POST /api/workspaces` | 40 live/key, 200/h per key, 50 global | Create an isolated workspace from a dataset |
| `POST /api/workspaces/:wsId/reset` | 200/h per key | Reset workspace to a dataset (kills/waits for busy sessions first) |
| `POST /api/workspaces/:wsId/exec` | 256 KB, 600/min per key, 4 concurrent/key | Execute SQL on pinned session A or B |
| `POST /api/workspaces/:wsId/import` | 6 MB, 200/h & 150 MB/h per key, 1 concurrent/key | Bulk-import a `.sql` script into the workspace |
| `GET /api/workspaces/:wsId/export` | 200/h per key, 1 per workspace, 2 on the server, 75 s | Stream the workspace as a `.sql` file |
| `GET /api/workspaces/:wsId/schema` | 1,200/min per key, 3 reads at a time (others wait up to 2 s) | Introspect tables, columns, indexes, FKs, triggers, views |
| `POST /api/workspaces/:wsId/sessions/:session/kill` | 600/min per key | `KILL QUERY` on a running statement |
| `POST /api/workspaces/:wsId/close` | 600/min per key, cookie-checked | `sendBeacon` on `pagehide`: this page has left. Starts the grace time when it was the last one |
| `DELETE /api/workspaces/:wsId` | 600/min per key | Drop workspace database and user (kills/waits for busy sessions first) |

## Sessions and Values

- **Settings:** each `exec` carries the five switches of the Session panel (safe updates, `ONLY_FULL_GROUP_BY`, strict mode, isolation, autocommit), checked by the JSON schema. The server applies them once per connection, before the first statement of the visitor, so a manual `SET SESSION` stays in force. The 5 s statement limit is not one of them.
- **Lost connections:** when a connection was closed after 10 idle minutes or was lost, the next answer has `sessionReplaced: true` and the app shows a notice.
- **Values:** integers above 2^53 are sent as text. Values that MariaDB marks as binary are sent as text if they are valid UTF-8 without control characters, otherwise as `0x…`.
- **Table lists** are read through the admin pool, 3 at a time. Requests for the same workspace share one read, but never across a reset.

## Export

`GET /api/workspaces/:wsId/export` streams one `.sql` file. It runs as the workspace's own user on a third connection, in a read-only consistent snapshot, so uncommitted changes of the sessions A and B are not in it.

- **Order:** sequences, tables with data, functions and procedures, views (each after the views it reads, taken from the definition that the server stores), triggers. Triggers come last, so they do not fire for the exported rows. Views that no longer work are left out, and a comment gives their number.
- **Short statements:** `MAX_STATEMENT_TIME` (5 s) also counts the time a `SELECT` waits for a slow reader. So each `SELECT` is read to its end first (about 512 KB) and sent after that. The next one continues at the position reached. `USE INDEX ()` reads in table order, which cannot change inside the snapshot, so tables without a primary key work too.
- **Values:** numbers, dates and text as the server prints them, binary values as `0x…`, `FLOAT` through `DOUBLE` so that no digit is lost.
- **End mark:** the last line is `-- Export complete`. After an error or the time limit it is `-- Export failed: …` with the reason, for example a locked table, and the browser saves nothing.
- **Not included:** temporary tables, the old row versions of system-versioned tables, and events (a workspace cannot have any). A single row larger than 4 MB as SQL text cannot be imported here again (`max_allowed_packet`).
- **Sequences** continue after the values that the server had reserved (`CACHE`, 1,000 by default), so numbers can be skipped. A short sequence without `CYCLE` can be used up in the copy.
- A cancelled download, a reset or a delete ends the export and its connection at once.

## Client-Side Analysis, Diagram, and Exercises

These tools load on demand in the browser and add no server endpoints or server-side storage:

- **Explain (`Plan` tab):** Rewrites a single `SELECT` / `WITH … SELECT` statement with `ANALYZE FORMAT=JSON`, or a single `INSERT` / `UPDATE` / `DELETE` / `REPLACE` statement with `EXPLAIN FORMAT=JSON` (estimated, never executed), and sends it through the normal `/exec` route as the workspace's own `ws_<hex>` user. MariaDB has no plan for other statements (`EXPLAIN CREATE TABLE` is a syntax error), so `web/src/utils/explain-describe.ts` describes them in the browser and sends nothing. For `CREATE TABLE … AS SELECT` and `CREATE VIEW`, only the inner query goes to `/exec`, with `EXPLAIN FORMAT=JSON`. Refuses multi-statement scripts, unknown statements, and executable conditional comments.
- **Diagram (`Diagram` tab):** Computes a layered SVG layout directly from `GET …/schema` with referenced tables on the left and crow's-foot markers on the referencing columns. Renders pure Vue SVG nodes with no `v-html` and updates automatically whenever the schema changes.
- **Exercise links (`#q=2.…`):** Extends the fragment-only share link format with a task string and a salted SHA-256 fingerprint of the expected result set (4-decimal numeric normalization, `NULL` distinct from `''`, optional row-order hash). The lecturer's reference SQL is verified twice against `/exec` in the browser and never written into the link. Student runs are checked locally with Web Crypto; neither the task nor the verdict is sent to the server.

## Editor State in the Browser

Tabs, history and settings are only in `localStorage` (`sql-scratchpad:v1`), never on the server. All windows of a browser use the same entry, so each window merges before it saves and when a `storage` event arrives (`web/src/utils/window-sync.ts`): per tab the newer edit wins, closed tabs are on a list so that a late window cannot bring them back, and the histories are joined. If you type in a tab that another window has changed in the meantime, your text goes to a new tab, so both texts stay.

The workspace id, the dataset and the open-transaction mark belong together and have one time of change (`dbEdited`). The newest wins in all windows. A second time (`schemaEdited`) tells the other windows when to read the table list again. A window with a running query follows when the query ends.

## Share Links

`https://<host>/#q=1.<data>`: `1` is the version, and `<data>` is JSON, packed with gzip and base64url. The fields are `v`, `dataset`, `title`, `sql` and, with own tables, `setup` (an export file). It all happens in `web/src/utils/share-link.ts`; there is no route for it.

- **Private:** browsers do not send the part after `#`, so no request and no log has it. The app removes it from the address bar after reading.
- **Strict reading:** at most 1 MB unpacked, exactly these fields, a known version and a known dataset. Anything else gives one message and the app goes on.
- **No surprise:** a dialog shows the title, the dataset and all SQL as plain text. Characters that are invisible or turn the reading direction are shown as `⟨U+202E⟩`. The text is split into blocks of at most 2,000 characters, and only those in view are laid out, because a long one can freeze a browser. **Open** adds an editor tab and runs nothing.
- **Own tables** are loaded by the normal `POST …/import` with all its limits, as the visitor's own database user. This, or another dataset, replaces the database, so the dialog says so and offers the export first.

## Janitor

A periodic background sweep (every 5 minutes by default; skips workspaces/sessions with an active query):

1. Expires workspaces past their idle TTL (**2 h** default) or absolute max lifetime (**12 h** default).
2. Closes idle pinned sessions (**10 min** default), rolling back any open transaction first.
3. Resets any workspace whose `information_schema.TABLES` size exceeds the 50 MB cap.
