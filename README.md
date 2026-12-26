# SQL Scratchpad

> A lightweight SQL playground in the browser with a desktop-style layout, backed by real **MariaDB 11.4 LTS** isolated workspaces.

[![Website](https://img.shields.io/badge/website-sql--scratchpad.com-blue)](https://sql-scratchpad.com)
[![Source](https://img.shields.io/badge/source-hexawulf%2Fsql--scratchpad-181717?logo=github&logoColor=white)](https://github.com/hexawulf/sql-scratchpad)
[![Release](https://img.shields.io/github/v/release/hexawulf/sql-scratchpad?label=release&color=brightgreen)](https://github.com/hexawulf/sql-scratchpad/releases/latest)
[![License](https://img.shields.io/badge/license-MIT-yellow)](LICENSE)
[![Docker Hub](https://img.shields.io/docker/v/0xwulf/sql-scratchpad?sort=semver&label=docker&color=2496ED&logo=docker&logoColor=white)](https://hub.docker.com/r/0xwulf/sql-scratchpad)
[![CI](https://github.com/hexawulf/sql-scratchpad/actions/workflows/ci.yml/badge.svg)](https://github.com/hexawulf/sql-scratchpad/actions/workflows/ci.yml)

![SQL Scratchpad workspace screenshot](https://raw.githubusercontent.com/hexawulf/sql-scratchpad/main/docs/screenshot.png)

## Features

- **Desktop-style layout:** resizable schema tree (tables, columns with PK/FK/UNI badges, indexes, triggers, views), multi-tab SQL editor, virtualized result grid, Messages pane, and timestamped status log.
- **CodeMirror 6 SQL editor:** MySQL/MariaDB syntax highlighting, schema-aware table/column autocomplete, error-line highlighting, SQL formatting (`Ctrl+Shift+F`), run selection/script (`F9` / `Ctrl+Shift+Enter`), and run statement under cursor (`Ctrl+Enter`).
- **Real MariaDB 11.4 isolation:** each workspace gets its own MariaDB database and dedicated least-privilege database user (`ws_<hex>`) with pinned connections so transactions, session variables, and temporary tables persist across runs.
- **Export and share:** download the whole workspace as one `.sql` file, or make a link to your query, with your tables if you like. A shared link never runs by itself.
- **Reload-safe:** tables, temporary tables, `@variables` and open transactions survive F5. Several windows keep each other's editor text.
- **Session toggles:** toggle `sql_safe_updates`, `ONLY_FULL_GROUP_BY`, `STRICT_TRANS_TABLES`, `autocommit`, and transaction isolation levels directly from the Session drawer.
- **Bring your own SQL:** import `.sql` scripts up to **6 MB** / **60,000 statements** (via the **Import .sql…** toolbar button or drag-and-drop onto the schema tree).
- **Built-in datasets:**
  - `sample-library` — an original 5-table library schema (`Authors`, `Books`, `BookAuthors`, `Members`, `Loans`; 60 rows, 5 foreign keys, `CHECK` constraint, `DATE` and `DECIMAL` columns) written from scratch in plain standard SQL.
  - `empty` — a blank database for writing DDL from scratch or importing your own `.sql` files.
- **Self-contained frontend:** fonts (JetBrains Mono) and assets are bundled locally — zero external CDN or font requests at runtime.

## Bring Your Own SQL

Use **Open** to load a `.sql` file into an editor tab, or **Import .sql…** (or drag and drop a `.sql` file onto the schema tree) to populate a workspace database directly:

- Choose **Fresh workspace** (resets to an empty database first) or **Add to current**.
- Detects read-only query scripts (files containing only `SELECT`/`WITH…SELECT`/`SHOW`/`EXPLAIN`/`DESCRIBE` or comments with no DDL/DML) before executing and offers **Open in editor** (or **Import anyway**).
- Runs strictly under the workspace's own unprivileged MariaDB user (never as admin), keeping all isolation and statement-time limits active.
- Supports `DELIMITER` blocks for triggers and stored routines (including UTF-8 BOM files).
- Automatically skips non-applicable dump headers (`CREATE DATABASE`, `USE`, `DROP DATABASE`, `SET GLOBAL`, `LOCK/UNLOCK TABLES`, and session/charset `/*!40101 SET … */` / `DISABLE KEYS` headers) while executing real conditional-comment DDL (`/*!50001 CREATE … VIEW */`, `/*!50003 CREATE TRIGGER */`).
- Automatically strips `DEFINER=<user>@<host>` and `SQL SECURITY DEFINER` from imported views, triggers, procedures, functions, and events and reports every skipped or rewritten statement in the summary.
- Surfaces contextual dataset hints on `ER_NO_SUCH_TABLE` (1146) import errors and offers an **Open in editor** button on failed imports (≤ 256 KB).

## Take Your Work With You

- **Export .sql** saves tables with data, sequences, functions, procedures, views and triggers. The file loads here (up to the 6 MB import limit) and in the plain `mariadb` client. Uncommitted changes, temporary tables and the old row versions of system-versioned tables are not in it.
- **Share** makes a link of at most 8,000 characters. The query, and your tables if you include them, are in the part after `#`, which browsers never send to a server. Everyone who has the link can read them. The person who opens it first sees the complete SQL, and is warned before their own database is replaced.

## Privacy

- **No accounts and no analytics.**
- **No SQL text or imported file contents are logged.**
- **Ephemeral server state:** a workspace is deleted 2 minutes after you close its last page, after 2 h without use, and after 12 h at the latest (defaults, see [Self-Hosting](docs/SELF-HOSTING.md)). Use **Export .sql** to keep it.
- **Browser-local state:** editor tabs, query history, and UI preferences stay exclusively in your browser's `localStorage`.
- **Shared queries** are only in the link itself. The server does not store or see them.

## Security

- **Isolation:** every workspace runs under its own MariaDB user, which has rights only on its own database. The admin account never runs user SQL.
- **Hard limits:** wall-clock timeouts, statement caps, streamed results with row and byte caps, per-workspace storage caps, per-IP workspace and import budgets, and rate limits on every API route.
- **Denylist:** `GRANT`, file I/O, `SONAME` plugins, dynamic SQL, advisory locks and global metadata queries are blocked, including inside conditional comments.
- **Hardened containers:** read-only root-owned app code, dropped capabilities, `no-new-privileges`, `pids_limit`, and digest-pinned base images.
- **Audited:** the full 2026-11-25 security audit (65 verified findings, all 5 high-severity fixed) is in [docs/security/SECURITY_AUDIT_2026-11-25.md](docs/security/SECURITY_AUDIT_2026-11-25.md). Report vulnerabilities as described in [SECURITY.md](SECURITY.md).

## Self-Hosting Quick Start

Prerequisites: Docker Engine and Docker Compose v2.

```bash
git clone https://github.com/hexawulf/sql-scratchpad.git
cd sql-scratchpad
cp deploy/db.env.example deploy/db.env
cp deploy/app.env.example deploy/app.env
```

Generate strong random passwords (for example with `openssl rand -base64 32`), put matching `SQLSCRATCHPAD_ADMIN_PASSWORD` values in `deploy/db.env` and `deploy/app.env`, set `MARIADB_ROOT_PASSWORD` only in `deploy/db.env`, lock down permissions, and start the stack:

```bash
chmod 600 deploy/db.env deploy/app.env
docker compose -f deploy/docker-compose.yml pull ; docker compose -f deploy/docker-compose.yml up -d
```

SQL Scratchpad listens on `http://127.0.0.1:5050` by default using prebuilt multi-arch (`linux/amd64`, `linux/arm64`) images from Docker Hub (`0xwulf/sql-scratchpad` and `0xwulf/sql-scratchpad-db`). Each release `vX.Y.Z` publishes the tags `X.Y.Z`, `X.Y` and `latest` for both images. Pin an exact version (ideally with its `@sha256` digest) in production. To build from source instead, use `deploy/docker-compose.build.yml`. See [docs/SELF-HOSTING.md](docs/SELF-HOSTING.md) for configuration, reverse-proxy setup, and maintenance.

## Documentation

- [Architecture](docs/ARCHITECTURE.md)
- [Self-Hosting Guide](docs/SELF-HOSTING.md)
- [Security & Threat Model](SECURITY.md)
- [Changelog](CHANGELOG.md)
- [Third-Party Notices](THIRD_PARTY_NOTICES.md)

## License

MIT — see [LICENSE](LICENSE). Bundled font and library notices are listed in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
