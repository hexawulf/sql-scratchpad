#!/usr/bin/env bash
# scripts/compose-smoke.sh: starts the production compose file with locally built images.
#
# Author: 0xWulf
# Description: Copies deploy/ to a temporary directory, sets random passwords, starts
#   deploy/docker-compose.yml with only the images, the port and the health interval replaced, and
#   runs a query in a new workspace. Then it removes the containers, starts them again on the same
#   volume and repeats the query. Each time it compares the settings, users and rights of the
#   database with scripts/compose-smoke-db.txt. Removes everything it started.
# Usage: scripts/compose-smoke.sh <app image> <db image>   (SMOKE_PORT, default 5254)
# Modified: 2027-01-01
set -euo pipefail

app_image="${1:?app image}" db_image="${2:?db image}" port="${SMOKE_PORT:-5254}"
base="http://127.0.0.1:${port}"
dir="$(mktemp -d)"
cp deploy/docker-compose.yml "$dir/"

admin="$(openssl rand -hex 24)"
umask 077
sed -e "s/^SQLSCRATCHPAD_ADMIN_PASSWORD=.*/SQLSCRATCHPAD_ADMIN_PASSWORD=${admin}/" \
  deploy/app.env.example >"$dir/app.env"
sed -e "s/^SQLSCRATCHPAD_ADMIN_PASSWORD=.*/SQLSCRATCHPAD_ADMIN_PASSWORD=${admin}/" \
  -e "s/^MARIADB_ROOT_PASSWORD=.*/MARIADB_ROOT_PASSWORD=$(openssl rand -hex 24)/" \
  deploy/db.env.example >"$dir/db.env"
cat >"$dir/local.yml" <<YML
services:
  db: { image: '${db_image}', pull_policy: never, healthcheck: { interval: 3s } }
  app: { image: '${app_image}', pull_policy: never, healthcheck: { interval: 3s }, ports: !override ['127.0.0.1:${port}:5050'] }
YML

compose() {
  docker compose -p "sqlsp-smoke-$$" -f "$dir/docker-compose.yml" -f "$dir/local.yml" "$@"
}
finish() {
  local status=$?
  if [ "$status" -ne 0 ]; then cat "$dir/up.log"; compose ps -a; compose logs --tail 40; fi
  compose down -v --timeout 5 >/dev/null 2>&1 || true
  rm -r "$dir"
  exit "$status"
}
trap finish EXIT

# What protects the server is in this image, not in the test database of CI.
check_db() {
  compose exec -T db sh -c 'exec mariadb -uroot -p"$MARIADB_ROOT_PASSWORD" -N' >"$dir/db.txt" <<'SQL'
SELECT @@local_infile, @@secure_file_priv, @@max_statement_time, @@max_recursive_iterations, @@max_allowed_packet, @@max_connections, @@sql_mode;
SELECT @@enforce_storage_engine, @@innodb_temp_data_file_path;
SHOW GRANTS FOR 'scratchpad_admin'@'%';
SELECT CONCAT(User, '@', Host) FROM mysql.user WHERE User NOT IN ('mariadb.sys', 'healthcheck') ORDER BY 1;
SQL
  # A visitor must not get more memory by asking for it.
  compose exec -T db sh -c 'exec mariadb -uroot -p"$MARIADB_ROOT_PASSWORD" -N' >>"$dir/db.txt" <<'SQL'
SET sort_buffer_size = 1 << 30, join_buffer_size = 1 << 30, read_buffer_size = 1 << 30, read_rnd_buffer_size = 1 << 30, tmp_table_size = 1 << 30, tmp_memory_table_size = 1 << 30, max_heap_table_size = 1 << 30, max_session_mem_used = 1 << 40;
SELECT @@sort_buffer_size, @@join_buffer_size, @@read_buffer_size, @@read_rnd_buffer_size, @@tmp_table_size, @@tmp_memory_table_size, @@max_heap_table_size, @@max_session_mem_used;
SQL
  sed -E "s/ IDENTIFIED BY PASSWORD '[^']+'//" "$dir/db.txt" | diff - scripts/compose-smoke-db.txt
}

for start in first second; do
  compose up -d --wait --wait-timeout 120 >"$dir/up.log" 2>&1
  check_db
  curl -fsS "$base/api/health" | jq -e '.status == "ok"' >/dev/null
  ws="$(curl -fsS -c "$dir/cookies" -H 'content-type: application/json' \
    -d '{"dataset":"sample-library"}' "$base/api/workspaces" | jq -er .wsId)"
  rows="$(curl -fsS -b "$dir/cookies" -H 'content-type: application/json' \
    -d '{"sql":"SELECT COUNT(*) FROM Books"}' "$base/api/workspaces/$ws/exec" | jq -er '.results[0].rows[0][0]')"
  test "$rows" -gt 0
  curl -fsS -b "$dir/cookies" "$base/api/workspaces/$ws/export" | tail -n 1 | grep -q 'Export complete'
  echo "PASS  $start start: healthy, ${rows} books, export complete"
  if [ "$start" = first ]; then compose down --timeout 5 >/dev/null 2>&1; fi
done
