# Using SQL Scratchpad in a Classroom

SQL Scratchpad lets a whole room run real MariaDB 11.4 queries in the browser with no sign-in and no local install.

## Getting a room online

- Share the site URL (or an exercise link) with your students.
- Up to **40 people behind one campus Wi-Fi / NAT address** can hold a live workspace at the same time (global cap: **50** workspaces on one server).
- If a room hits the limit, a place frees up about **2 minutes** after someone closes their tab.
- Open **Session → Text size → Presentation (20 px)** on the projector so code, results, plans, and diagrams stay readable from the back row.

## Limits at a glance

| Resource | Default limit |
|---|---|
| Live workspaces per network (IP / IPv6 `/64`) | 40 |
| Live workspaces on the server | 50 |
| Statement execution time | 5 seconds |
| Rows returned per query | 1,000 rows |
| Workspace storage | 50 MB per student |
| Workspace lifetime | 2 min after last tab closes; 2 h idle; 12 h max |
| Exercise link size | 8,000 characters |

## Creating an exercise step by step

Everything lives in the link after `#`. The server stores nothing, and **your solution is never placed in the link**.

1. Pick a dataset (for example **Sample: Campus**) or create your own small tables on **Empty**.
2. Write and test your reference `SELECT` or `WITH` query in the active tab.
   - Give every calculated column a name with `AS`. Students see the column names, and without `AS` the name is the expression itself, for example `COUNT(*)`.
3. Click **Share** and tick **Make this an exercise**.
   - If you created custom tables, leave **Include my tables and data** ticked.
4. Write the task in plain text (up to 2,000 characters).
5. Optionally add starter text for the student editor.
6. Leave **Row order matters** off unless the task requires a strict sort with no ties.
7. SQL Scratchpad runs your query **twice** to confirm it is deterministic, shows the expected row count and columns, and builds the `#q=2.…` link.
8. Click **Copy link** and send it to students (QR code, chat, or LMS).

### Complete example on Sample: Campus

- **Dataset:** `Sample: Campus`
- **Reference solution (stays in your tab, never in the link):**
  ```sql
  SELECT c.title, COUNT(e.score) AS graded, ROUND(AVG(e.score), 1) AS average
  FROM Courses c
  JOIN Enrolments e USING (course_id)
  GROUP BY c.course_id, c.title;
  ```
- **Task:** `List each course title, how many graded scores it has, and its average score rounded to 1 decimal.`
- **Start text:** `-- Write a SELECT query using Courses and Enrolments`
- **Row order matters:** Off
- **Preview shown to lecturer:** `Expected: 20 rows, columns title, graded, average`

When students open the link, they see the task and expected columns, press **Open**, write their own query in any equivalent SQL style, and press **Run** for an immediate verdict (`Correct.`, row-count mismatch, value mismatch, or order mismatch).

## What exercise checking can and cannot check

**Can check:**
- Any deterministic `SELECT` or `WITH … SELECT` query returning up to 1,000 rows.
- Equivalent SQL styles (`JOIN` vs subquery, `CTE` vs derived table, different column aliases, `AVG` vs `SUM / COUNT`).
- Column count and column order, duplicate row counts, `NULL` vs empty string `''`, numeric equality to 4 decimal places, and `DATE` vs midnight `DATETIME`.
- Row order when **Row order matters** is ticked.

**Cannot check:**
- Who wrote the query. The check is for practice, not for grades: a short result, such as one count, can be guessed from the data in the link, and `SELECT 42` passes if the answer is 42.
- Ties. With **Row order matters**, two rows with the same sort value can come in either order, and a correct query can then be judged wrong. Add a column to `ORDER BY` that makes the order unique.
- Nondeterministic queries (`RAND()`, `NOW()`, unordered `LIMIT` without deterministic `ORDER BY`).
- Results truncated at 1,000 rows.
- DDL or DML side effects (`CREATE TABLE`, `INSERT`, `UPDATE`, `DELETE`) — exercises check the output of a single `SELECT` / `WITH`.
- Browsers running over plain HTTP on a non-localhost address (Web Crypto SHA-256 requires HTTPS or `localhost`).

## Data lifetime and student permissions

- Each student works in their own isolated MariaDB database (`ws_<hex>`) and cannot see or modify anyone else's tables.
- Students can create indexes, alter tables, run transactions, and test mistakes freely. If they change the tables and get a wrong result on an exercise, **Start again** restores the original dataset or shared tables while keeping their SQL text.
- Workspaces are temporary. Students who want to keep their work should use **File → Save .sql** (for the query) or **File → Export .sql** (for the whole database).
