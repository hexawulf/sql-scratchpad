import { adaptShortcuts, isMacPlatform } from './platform';

const RAW_CAMPUS_TOUR_SQL = `-- This is your own MariaDB database. Change anything, nobody else sees it.
-- Put the cursor in a statement and press Ctrl+Enter.

-- 1. Average score per course
SELECT c.title, COUNT(e.score) AS graded, ROUND(AVG(e.score), 1) AS average
FROM Courses c
JOIN Enrolments e USING (course_id)
GROUP BY c.course_id, c.title
ORDER BY average DESC;

-- 2. Everything you must pass before Query Optimization
WITH RECURSIVE path AS (
  SELECT course_id, title, prerequisite_id, 0 AS step
  FROM Courses WHERE title = 'Query Optimization'
  UNION ALL
  SELECT c.course_id, c.title, c.prerequisite_id, p.step + 1
  FROM Courses c JOIN path p ON c.course_id = p.prerequisite_id
)
SELECT step, title FROM path ORDER BY step DESC;

-- 3. Press Explain on this one: MariaDB reads all 1,000 students
SELECT * FROM Students WHERE last_name = 'Okafor';

-- 4. Run this, then press Explain on number 3 again
CREATE INDEX idx_students_last_name ON Students (last_name);
`;

const RAW_LIBRARY_TOUR_SQL = `-- This is your own MariaDB database. Change anything, nobody else sees it.
-- Put the cursor in a statement and press Ctrl+Enter.

-- 1. Books by genre
SELECT genre, COUNT(*) AS books, ROUND(AVG(price), 2) AS avg_price
FROM Books
GROUP BY genre
ORDER BY books DESC;

-- 2. Open loans with member and book title
SELECT m.full_name, b.title, l.due_date
FROM Loans l
JOIN Members m USING (member_id)
JOIN Books b USING (book_id)
WHERE l.returned_date IS NULL
ORDER BY l.due_date;
`;

export function buildTourTab(
  datasetId: string,
  mac = isMacPlatform(),
): { title: string; sql: string; cursor: number } | null {
  const raw =
    datasetId === 'sample-campus'
      ? RAW_CAMPUS_TOUR_SQL
      : datasetId === 'sample-library'
        ? RAW_LIBRARY_TOUR_SQL
        : null;
  if (!raw) return null;
  const sql = adaptShortcuts(raw, mac);
  const firstSelect = sql.indexOf('SELECT ');
  return {
    title: 'tour.sql',
    sql,
    cursor: firstSelect >= 0 ? firstSelect : 0,
  };
}
