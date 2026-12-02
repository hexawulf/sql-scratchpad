// Loaded with a dynamic import from SqlEditor.vue, so this module and the
// MariaDB-only part of sql-formatter form their own chunk. Named imports keep
// the other dialects tree-shaken out.
import { formatDialect, mariadb } from 'sql-formatter';

export function formatSql(sql: string): string {
  return formatDialect(sql, {
    dialect: mariadb,
    keywordCase: 'upper',
    tabWidth: 2,
  });
}
