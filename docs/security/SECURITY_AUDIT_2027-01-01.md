# Security audit of SQL Scratchpad, 2027-01-01

Commit `78dcc0f` (version 1.2.0). The fixes are in version 1.2.1.

## Summary

The audit looked at 14 layers: authentication, authorization, injection, secrets, cryptography, API, web, logging, business logic, infrastructure, containers, dependencies, CI/CD and LLM features (none exist). It gives most attention to the code that is new since the audit of 2026-12-27, which is published here too.

No way was found to read or change the data of another visitor. The two most important fixes: one session can no longer use most of the memory of the database, and a visitor can no longer switch off the time limit of a statement.

**One High finding is open: INFRA-301.** It concerns availability, not data. Findings that are not fixed have only a neutral title here. To report a problem, see [SECURITY.md](../../SECURITY.md).

| Severity | Fixed or documented | Open, deferred or manual | Reported only |
|---|---:|---:|---:|
| High | 1 | 1 | 0 |
| Medium | 3 | 0 | 0 |
| Low | 15 | 5 | 0 |
| Info | 4 | 0 | 11 |

## Findings

| ID | Severity | Title | Status |
|---|---|---|---|
| INFRA-301 | High | Resource limits of the database container | **Open**, partly reduced. Needs a decision of the maintainer |
| INFRA-302 | High | Memory of one database session | **Fixed** in 544a2b5 |
| INJECTION-301 | Medium | A visitor can switch off the time limit of a statement | **Fixed** in 93e5331 |
| LOGIC-201 | Medium | Explain sends a script with a DELIMITER line, and does not note a change of the database | **Fixed** in 714c65b |
| LOGIC-202 | Medium | The server runs SQL in a # comment, or behind a -- that is no comment | **Fixed** in 714c65b |
| INJECTION-302 | Low | The denylist takes -- before a wide space for a comment | **Fixed** in 714c65b |
| AUTHZ-201 | Low | Stop uses a thread id from before a restart of the database (also LOGIC-203) | **Fixed** in bee58af |
| API-301 | Low | The error of a visitor can look like a restart of the database | **Fixed** in 2e6d55e (a visitor who forges both the number and the state of the error still gets this answer, but only in the own session) |
| INFRA-303 | Low | No database connections left for the app when all workspaces are full | **Fixed** in 544a2b5 |
| INFRA-304 | Low | The command for seeding Campus is wrong, and the swap of the tables is not atomic | **Fixed** in 0080229 |
| DEPS-201 | Low | Advisories for glob and minimatch, development only | **Fixed** in 66b5855 |
| CICD-201 | Low | Approval of releases | Manual action (GitHub setting) |
| CICD-202 | Low | Order and source of the published images, part 1 | Deferred: only a real release can prove the change |
| CICD-203 | Low | Scope of a registry token | Manual action, needs a decision |
| CICD-204 | Low | Order and source of the published images, part 2 | Deferred: only a real release can prove the change |
| CICD-205 | Low | The changelog is checked after the images are public | **Fixed** in 651ea03 |
| CICD-206 | Low | Release assets can be replaced | Manual action (GitHub setting) |
| LOGIC-204 | Low | A workspace with more than 8 open pages is never freed early | **Fixed** in 2e47f7a (the limit is 64 pages now) |
| LOGIC-205 | Low | Text typed in a background tab is replaced by another window | **Fixed** in bec20ca |
| LOGIC-206 | Low | The exercise check compares very small and large numbers as text | **Fixed** in bec20ca (rows with the same sort value: documented) |
| CRYPTO-201 | Low | A short result can be guessed from an exercise link (also LOGIC-207) | **Documented** in 0080229: the check is for practice, not for grades |
| WEB-201 | Low | The exercise dialog does not show how many statements the starter SQL has | **Fixed** in bec20ca |
| WEB-202 | Low | A schema with very many relations freezes the page | **Fixed** in bec20ca |
| WEB-203 | Low | Deeply nested JSON freezes the page | **Fixed** in bec20ca |
| WEB-207 | Low | A long chain of ANALYZE freezes Explain | **Fixed** in 714c65b |
| WEB-205 | Info | Malformed URLs and missing files get an answer without all headers | **Fixed** in 2e6d55e |
| WEB-206 | Info | The editor does not mark all hidden characters | **Fixed** in bec20ca |
| SECRETS-201 | Info | Patterns for key files are missing in .dockerignore | **Fixed** in 651ea03 |
| INFRA-305 | Info | Root password in the arguments of a documented command | **Fixed** in 0080229 |
| AUTHN-201 | Info | Lifetime of the ownership cookie | Reported |
| AUTHN-202 | Info | Effect of a wrong TRUST_PROXY | Reported |
| AUTHZ-202 | Info | Rights of the account for schema reads | Reported |
| AUTHZ-203 | Info | Places in the closing period | Reported |
| CONTAINERS-201 | Info | Swap of the database container | Reported |
| CONTAINERS-202 | Info | File system of the database container | Reported |
| DEPS-202 | Info | Severity of the dependency gate | Reported |
| CICD-207 | Info | Updates of scanner images | Reported |
| CICD-208 | Info | Actions settings of the repository | Reported |
| LOGIC-208 | Info | Numbers of tabs in two windows | Reported |
| WEB-204 | Info | Length of old share links | Reported |

## Method

- Each layer was read on its own. The findings were then checked again against the code, and where possible against a running app with MariaDB 11.4.
- The commits in the tables are those of the pull request for 1.2.1.
- The new regression tests fail on the code of 1.2.0 and pass on 1.2.1. The exceptions are fixes in configuration files, which the smoke test of the built images checks.
- A reviewer who took no part in the work read all fixes and tried to break them. That found four defects in the first version of the fixes. They were corrected before this report.
- About 10 million random scripts gave no case in which Explain and the server disagree on the number of statements.
- `pnpm audit` reports 0 advisories, development packages included. Trivy finds no fixable High or Critical vulnerability in the two images.

## The audit of 2026-12-27

This audit of version 0.6.0 (commit `ada047c`) had 65 findings. It was not published before. The status is that of version 1.2.1.

| ID | Severity | Title | Status |
|---|---|---|---|
| API-001 | High | Quadratic CPU in the statement splitter (unclosed /* comment, and DELIMITER-prefixed single line) freezes the single-process event loop for all tenants | **Fixed** in 8864ebc |
| GAP-001 | High | A visitor raises SET SESSION max_error_count and amplifies SHOW WARNINGS into an uncapped response, OOM-killing the app | **Fixed** in 0faa3fa |
| GAP-002 | High | Column names do not count towards the 5 MB of an answer | **Fixed** in 0faa3fa, cd3f28e, 3eae278 |
| GAP-003 | High | The driver keeps a compiled reader for each of 15,000 result shapes | **Fixed** in 0faa3fa, a7cb58e |
| GAP-004 | High | The table list has no size limit | **Fixed** in 66e4181, ac07065 |
| GAP-005 | High | The size of one row | Partly fixed in 682fc07. The rest is part of INFRA-301 |
| INFRA-101 | High | Temporary tables in memory | **Fixed** in 1.0.0 |
| INFRA-201 | High | Resource limits of the database container | **Open**, see INFRA-301 |
| INFRA-202 | High | Memory of one database session | **Fixed** in 544a2b5, see INFRA-302 |
| INJECTION-001 | High | A leading DELIMITER directive skips the statement-count pre-check, so a ~1 MB /import OOM-kills the 128 MB-heap app | **Fixed** in 8864ebc |
| API-002 | Medium | Two slow/never-read export downloads occupy both global export slots, blocking export for everybody | **Fixed** in 949389e |
| CICD-101 | Medium | Approval of releases | Done: the release environment has a reviewer. For the rest see CICD-201 |
| CONTAINERS-101 | Medium | Unread /exec responses stay buffered in app memory and are uncounted, letting one visitor push the 192 MB app over its limit | **Fixed** in a42758e, cd3f28e |
| INFRA-103 | Medium | Size of temporary tables | **Fixed** in 1.0.0 |
| LOGIC-101 | Medium | Import concurrency slots (per-IP and global) leak permanently when an import client disconnects mid-handler | **Fixed** in 8174b8d |
| WEB-001 | Medium | A bare carriage return in a shared link hides SQL: the preview shows one commented statement, the editor runs two | **Fixed** in 6aa4778 |
| API-004 | Low | Unauthenticated static/health/datasets routes have no rate limit (filesystem read per request; also lets a flood evict the 30 MB Docker log ring) | **Fixed** in ead9df9 |
| GAP-006 | Low | An export and a lost database connection | Deferred |
| CICD-102 | Low | Order and source of the published images, part 1 | Deferred, see CICD-202 |
| CICD-103 | Low | Helper images in the release build use mutable tags; one runs privileged in the token-holding job | **Fixed** in 4eeabed |
| CICD-104 | Low | Scope of a registry token | See CICD-203 |
| CICD-105 | Low | Order and source of the published images, part 2 | Deferred, see CICD-204 |
| CICD-107 | Low | The workflow contract test stays green when the release gates are switched off | **Fixed** in 4eeabed |
| CICD-108 | Low | Isolation tests run on a hand-provisioned stock MariaDB, not on the shipped db image | **Fixed** in d3b36df |
| CICD-109 | Low | The documented attestation check accepts attestations from any repository of the owner | **Fixed** in de6885f |
| CICD-110 | Low | Release assets can be replaced | See CICD-206 |
| CICD-111 | Low | Dependabot has no cooldown in any of the four ecosystems | **Fixed** in ca929ab |
| DEPS-002 | Low | pnpm supply-chain settings at defaults: minimumReleaseAge not raised, trustPolicy off | **Fixed** in ca929ab |
| DEPS-003 | Low | Production image ships compiled test code, source maps and the hostile-SQL corpus from server/dist | **Fixed** in 56328d3 |
| INFRA-104 | Low | TRUST_PROXY breaks silently when Docker gives the edge network a new subnet, collapsing all visitors to one limit | **Fixed** in 9fd9b05, de6885f |
| INFRA-105 | Low | MAINTENANCE accepts only 1/true; yes/on/'1 ' silently leave the site open | **Fixed** in 9226fe9 |
| INFRA-106 | Low | Timer settings above ~24.8 days overflow setTimeout and fire after ~1 ms | **Fixed** in 9226fe9 |
| INJECTION-002 | Low | Pre-flight denylist bypass via backtick-quoted builtin names/schemas and high-version executable comments (cross-tenant advisory locks + global metadata) | **Fixed** in a784576 |
| INJECTION-003 | Low | Quadratic delimiter growth in export-engine delimited() lets a crafted routine/trigger body block the event loop during /export | **Fixed** in 4b25869, c47658d |
| LOGIC-102 | Low | Import mode 'fresh' wipes the workspace before the script is validated and bypasses the stricter /reset limit | **Fixed** in 4d52d8a |
| SECRETS-001 | Low | leak-guard internal-host hash list is a trivially reversible oracle of the private fleet hostnames | **Fixed** in ecf1a6a |
| SECRETS-002 | Low | leak-guard misses many ordinary ways internal data lands in a tracked file | **Fixed** in ecf1a6a |
| SECRETS-004 | Low | .gitignore does not cover extensionless private keys, .npmrc or generic credential files | **Fixed** in ecf1a6a |
| WEB-002 | Low | The leave beacon always gets 403 in Firefox, so the workspace lives on up to 2 h instead of 2 min | **Fixed** in ee6bee0 |
| WEB-003 | Low | A shared link can replace the visitor's work without warning because 'changed' is noted only after the /exec answer | **Fixed** in 6aa4778 |
| WEB-004 | Low | A tab with CR line ends breaks the editor after select-all + tab switch: later typing is not saved | **Fixed** in 6aa4778 |
| WEB-005 | Low | The share preview does not show where a line really ends, so commented-out SQL can look active | **Fixed** in 6aa4778 |
| WEB-006 | Low | A second shared link replaces the dialog of the first: the new one is lost or shows the old one's error | **Fixed** in e3f1bdf |
| WEB-007 | Low | On a plain-HTTP host another site keeps the window handle and can swap the shared query just before Open | **Fixed** in e3f1bdf, de6885f |
| API-003 | Info | Texts and version in answers | Reported |
| AUTHN-001 | Info | Lifetime of the ownership cookie | Reported, see AUTHN-201 |
| CICD-112 | Info | Updates of images in workflows | Reported |
| CICD-113 | Info | Actions settings of the repository | Reported, see CICD-208 |
| CICD-114 | Info | Actions settings of the repository | Reported, see CICD-208 |
| CICD-115 | Info | The image build ignores a failed build of the shared/server packages (';' chaining) | **Fixed** in 56328d3 |
| CICD-116 | Info | A Playwright test that fails then passes on retry counts as passed and is not reported | **Fixed** in 9560b29 |
| CONTAINERS-102 | Info | Runtime image still contains Yarn despite the comment about removing unused package managers | **Fixed** in 56328d3 |
| CONTAINERS-103 | Info | Chained commands in RUN steps | **Fixed** in 1.0.0 |
| CRYPTO-101 | Info | Connection between app and database | Reported |
| CRYPTO-102 | Info | Hash of addresses | Reported |
| CRYPTO-103 | Info | Names of workspaces | Reported |
| CRYPTO-104 | Info | Random numbers for tab ids | Reported |
| INFRA-107 | Info | TRUST_PROXY validator accepts /0 (crash) and over-wide /1 ranges that trust everyone | **Fixed** in 9226fe9 |
| INFRA-108 | Info | SECURITY.md describes secure_file_priv wrongly; the old INFRA-007 'NULL' fix must not be applied | **Fixed** in de6885f |
| INFRA-109 | Info | The self-hosting guide has no procedure to rotate the database passwords | **Fixed** in de6885f |
| LOGIC-103 | Info | Pinned-session creation leaks the MariaDB connection if the initial SET SESSION fails | **Fixed** in 8cdc041 |
| SECRETS-003 | Info | Metadata in the git history | Reported |
| WEB-008 | Info | Saved state is used without validating wsId/cursor; one bad value locks the app until storage is cleared | **Fixed** in 2de73f8 |
| WEB-009 | Info | Some invisible/look-alike characters stay unmarked in the preview; the title is raw outside the dialog | **Fixed** in 6aa4778 |
| WEB-010 | Info | Malformed URLs and missing files get an answer without all headers | **Fixed** in 2e6d55e, see WEB-205 |
