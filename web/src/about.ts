const SOURCE_URL = 'https://github.com/hexawulf/sql-scratchpad';
const SISTER_PROJECT_URL = 'https://py-scratchpad.com';

export const ABOUT_INFO = {
  tagline: 'SQL Scratchpad — a desktop-style SQL playground backed by MariaDB 11.4',
  version: __APP_VERSION__,
  gitSha: __GIT_SHA__,
  developerName: 'Erling Wulf Weinreich (0xWulf)',
  developerEmail: 'dev@0xwulf.dev',
  sourceUrl: SOURCE_URL,
  sisterProjectName: 'py-scratchpad.com',
  sisterProjectUrl: SISTER_PROJECT_URL,
  builtWith: 'MariaDB, Vue 3, CodeMirror 6, Fastify',
  privacy:
    'No accounts, no analytics, and no SQL logged. Workspaces are deleted 2 minutes after you close the page or after 2 h idle; editor tabs and history stay in your browser, and shared queries and exercises live only in their links.',
  disclaimer: 'Not affiliated with any university.',
} as const;
