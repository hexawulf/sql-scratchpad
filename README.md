# SQL Scratchpad

> A SQL playground in the browser backed by real **MariaDB 11.4** workspaces. No account, no install, no tracking.

[![Website](https://img.shields.io/badge/website-sql--scratchpad.com-blue)](https://sql-scratchpad.com)
[![Source](https://img.shields.io/badge/source-hexawulf%2Fsql--scratchpad-181717?logo=github&logoColor=white)](https://github.com/hexawulf/sql-scratchpad)
[![Release](https://img.shields.io/github/v/release/hexawulf/sql-scratchpad?label=release&color=brightgreen)](https://github.com/hexawulf/sql-scratchpad/releases/latest)
[![License](https://img.shields.io/badge/license-MIT-yellow)](LICENSE)
[![Docker Hub](https://img.shields.io/docker/v/0xwulf/sql-scratchpad?sort=semver&label=docker&color=2496ED&logo=docker&logoColor=white)](https://hub.docker.com/r/0xwulf/sql-scratchpad)
[![CI](https://github.com/hexawulf/sql-scratchpad/actions/workflows/ci.yml/badge.svg)](https://github.com/hexawulf/sql-scratchpad/actions/workflows/ci.yml)

![SQL Scratchpad showing a Library JOIN with 15 result rows and the Reset DB toolbar button](https://raw.githubusercontent.com/hexawulf/sql-scratchpad/main/docs/screenshot.png)

## What to try

- **First minute on Campus:** Open the site and run the guided tour on a 5-table university dataset (`Departments`, `Lecturers`, `Courses`, `Students`, `Enrolments`; 1,000 students, 3,465 enrolments). Switch to **Sample: Library** or **Empty** any time, or import your own `.sql` file up to 6 MB.
- **Explain:** Press **Explain** on a query to see how MariaDB reads each table, which index it uses, and how many rows it scans. Add an index and press **Explain** again to compare before and after. On statements without a query plan, such as `CREATE TABLE`, Explain says in words what they do.
- **Diagram:** Open the **Diagram** tab to see every table and foreign key as a live crow's-foot SVG diagram. Click a table to highlight its links, or double-click to preview rows.
- **SQL files:** Right-click a tab name (or press **F2**) to rename it; **File → Save .sql** downloads the file under that name.

![SQL Scratchpad live schema diagram of the Campus database](https://raw.githubusercontent.com/hexawulf/sql-scratchpad/main/docs/screenshot-diagram.png)

- **Exercises:** Write a query, open **Share**, and tick **Make this an exercise**. The link holds your task and a fingerprint of the expected rows, never your solution. Students open the link on a laptop or phone, write their own query, and see right away if their result matches. See [Classroom Guide](docs/CLASSROOM.md).
- **Readable results and errors:** Columns size to their content, double-click or Enter opens the full cell (with formatted JSON), typos on table or column names suggest a one-click fix, and Session settings include **Presentation** (20 px) text size.

## Privacy and isolation

- Each visitor gets an isolated MariaDB database and a dedicated least-privilege database user (`ws_<hex>`).
- No accounts, no analytics, and no SQL logging.
- Workspaces survive reloads and are deleted 2 minutes after you close the page (or after 2 hours idle / 12 hours max). Use **File → Export .sql** to keep your tables.
- Shared queries and exercises live only in the `#` fragment of the link. The server never stores or sees them.

## Self-hosting quick start

Requirements: Docker Engine and Docker Compose v2.

```bash
git clone https://github.com/hexawulf/sql-scratchpad.git
cd sql-scratchpad
cp deploy/db.env.example deploy/db.env
cp deploy/app.env.example deploy/app.env
```

Put strong random passwords in `deploy/db.env` and `deploy/app.env` (`SQLSCRATCHPAD_ADMIN_PASSWORD` must match in both; `MARIADB_ROOT_PASSWORD` belongs only in `deploy/db.env`), restrict permissions, and start the stack:

```bash
chmod 600 deploy/db.env deploy/app.env
docker compose -f deploy/docker-compose.yml pull ; docker compose -f deploy/docker-compose.yml up -d
```

The app listens on `http://127.0.0.1:5050` using prebuilt `linux/amd64` and `linux/arm64` images (`0xwulf/sql-scratchpad` and `0xwulf/sql-scratchpad-db`).

## Documentation

- [Classroom Guide](docs/CLASSROOM.md) — teaching a room, exercise links, and limits
- [Architecture](docs/ARCHITECTURE.md) — workspace isolation, execution, and client state
- [Self-Hosting Guide](docs/SELF-HOSTING.md) — Docker setup, environment variables, and upgrades
- [Security Policy](SECURITY.md) — threat model, controls, and reporting
- [Changelog](CHANGELOG.md) — release history
- [Third-Party Notices](THIRD_PARTY_NOTICES.md) — MIT license and bundled library notices
