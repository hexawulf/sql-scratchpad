#!/bin/sh
set -eu

SEED_FILE="/opt/sql-scratchpad-seeds/sample-campus.sql"
TARGET_DB="tpl_sample_campus"
STAGE_DB="tpl_sample_campus_stage"
OLD_DB="tpl_sample_campus_old"

if [ ! -f "${SEED_FILE}" ]; then
  echo "ERROR: Seed file not found at ${SEED_FILE}" >&2
  exit 1
fi

run_sql() {
  MYSQL_PWD="${MARIADB_ROOT_PASSWORD}" mariadb --protocol=socket -u root "$@"
}

# Build in a staging database first so an interrupted run never leaves a half-loaded template.
printf '%s\n' \
  "DROP DATABASE IF EXISTS \`${STAGE_DB}\`;" \
  "CREATE DATABASE \`${STAGE_DB}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;" \
  | run_sql
run_sql "${STAGE_DB}" < "${SEED_FILE}"

# Verify expected tables, row counts, and zero triggers before promoting.
TRIGGERS=$(printf '%s\n' \
  "SELECT COUNT(*) FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA = '${STAGE_DB}';" \
  | run_sql -N)
if [ "${TRIGGERS}" != "0" ]; then
  echo "ERROR: ${STAGE_DB} defines ${TRIGGERS} trigger(s); templates must not use triggers" >&2
  printf '%s\n' "DROP DATABASE IF EXISTS \`${STAGE_DB}\`;" | run_sql
  exit 1
fi

ROWS=$(printf '%s\n' \
  "SELECT COUNT(*) FROM \`${STAGE_DB}\`.Departments UNION ALL SELECT COUNT(*) FROM \`${STAGE_DB}\`.Lecturers UNION ALL SELECT COUNT(*) FROM \`${STAGE_DB}\`.Courses UNION ALL SELECT COUNT(*) FROM \`${STAGE_DB}\`.Students UNION ALL SELECT COUNT(*) FROM \`${STAGE_DB}\`.Enrolments;" \
  | run_sql -N | tr '\n' ',')
if [ "${ROWS}" != "5,12,20,1000,3465," ]; then
  echo "ERROR: unexpected row counts in ${STAGE_DB}: ${ROWS}" >&2
  printf '%s\n' "DROP DATABASE IF EXISTS \`${STAGE_DB}\`;" | run_sql
  exit 1
fi

# One RENAME TABLE statement moves the old tables out and the new ones in, so a visitor who gets a
# copy in this moment sees either all of the old tables or all of the new ones.
OLD=$(printf '%s\n' \
  "SELECT CONCAT('\`${TARGET_DB}\`.', TABLE_NAME, ' TO \`${OLD_DB}\`.', TABLE_NAME, ', ') FROM information_schema.TABLES WHERE TABLE_SCHEMA = '${TARGET_DB}' AND TABLE_NAME IN ('Departments', 'Lecturers', 'Courses', 'Students', 'Enrolments');" \
  | run_sql -N | tr '\n' ' ')
printf '%s\n' \
  "DROP DATABASE IF EXISTS \`${OLD_DB}\`;" \
  "CREATE DATABASE \`${OLD_DB}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;" \
  "CREATE DATABASE IF NOT EXISTS \`${TARGET_DB}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;" \
  "SET FOREIGN_KEY_CHECKS = 0;" \
  "RENAME TABLE ${OLD}\`${STAGE_DB}\`.Departments TO \`${TARGET_DB}\`.Departments, \`${STAGE_DB}\`.Lecturers TO \`${TARGET_DB}\`.Lecturers, \`${STAGE_DB}\`.Courses TO \`${TARGET_DB}\`.Courses, \`${STAGE_DB}\`.Students TO \`${TARGET_DB}\`.Students, \`${STAGE_DB}\`.Enrolments TO \`${TARGET_DB}\`.Enrolments;" \
  "SET FOREIGN_KEY_CHECKS = 1;" \
  "DROP DATABASE IF EXISTS \`${STAGE_DB}\`;" \
  "DROP DATABASE IF EXISTS \`${OLD_DB}\`;" \
  | run_sql

echo "${TARGET_DB} seeded from ${SEED_FILE}."
