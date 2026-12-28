import type { StatementResult } from '@sql-scratchpad/shared';
import { ApiHttpError } from '../engines/mariadb';
import type { StatusLogEntry } from '../types/state';

const WS_PREFIX_RE = /`?ws_[a-z0-9_]+`?\./gi;

/** Removes internal workspace schema prefixes (`ws_….`) from displayed error text. */
export function stripWorkspacePrefix(message: string): string {
  return message.replace(WS_PREFIX_RE, '');
}

function formatTimeHHMMSS(date: Date = new Date()): string {
  const hh = String(date.getHours()).padStart(2, '0');
  const mm = String(date.getMinutes()).padStart(2, '0');
  const ss = String(date.getSeconds()).padStart(2, '0');
  return `${hh}:${mm}:${ss}`;
}

export function formatDurationSeconds(durationMs: number): string {
  const seconds = Math.max(0, durationMs) / 1000;
  return seconds.toFixed(5);
}

/** Human-friendly execution time: up to 999 ms in ms, then seconds with 1 decimal. */
export function formatDurationHuman(durationMs: number): string {
  const ms = Math.max(0, durationMs);
  if (ms >= 1000) return `${(ms / 1000).toFixed(1)} s`;
  if (ms < 10) return `${Number(ms.toFixed(1))} ms`;
  return `${Math.round(ms)} ms`;
}

export function formatRowCount(count: number): string {
  const n = Math.max(0, Math.trunc(count));
  return n === 1 ? '1 row' : `${n.toLocaleString('en-US')} rows`;
}

export function formatStatementStatusLines(
  result: StatementResult,
  date: Date = new Date(),
): Omit<StatusLogEntry, 'id'>[] {
  const ts = formatTimeHHMMSS(date);
  const lines: Omit<StatusLogEntry, 'id'>[] = [];

  if (result.kind === 'error') {
    const err = result.error;
    const errnoPart = err?.errno !== undefined ? ` ${err.errno}` : '';
    const statePart = err?.sqlState ? ` (${err.sqlState})` : '';
    const msg = stripWorkspacePrefix(err?.message ?? 'Unknown SQL error');
    lines.push({
      timestamp: ts,
      level: 'error',
      message: `[${ts}] ERROR${errnoPart}${statePart}: ${msg}`,
    });
  } else if (result.kind === 'rows') {
    const dur = formatDurationHuman(result.durationMs);
    const count = result.rowCount ?? result.rows?.length ?? 0;
    const truncNote = result.truncated ? ` (first ${count.toLocaleString('en-US')} rows)` : '';
    lines.push({
      timestamp: ts,
      level: 'info',
      message: `[${ts}] ${formatRowCount(count)} in ${dur}${truncNote}`,
    });
  } else {
    const dur = formatDurationHuman(result.durationMs);
    const count = result.affectedRows ?? 0;
    lines.push({
      timestamp: ts,
      level: 'info',
      message: `[${ts}] ${formatRowCount(count)} changed in ${dur}`,
    });
  }

  if (result.warnings && result.warnings.length > 0) {
    for (const w of result.warnings) {
      lines.push({
        timestamp: ts,
        level: 'warning',
        message: `[${ts}] ${w.level} ${w.code}: ${w.message}`,
      });
    }
  }

  return lines;
}

export function formatNoticeLine(
  text: string,
  level: StatusLogEntry['level'] = 'notice',
  date: Date = new Date(),
): Omit<StatusLogEntry, 'id'> {
  const ts = formatTimeHHMMSS(date);
  return {
    timestamp: ts,
    level,
    message: `[${ts}] ${text}`,
  };
}

function formatRetryAfter(seconds: number): string {
  const [n, unit] = seconds < 60 ? [seconds, 'second'] : [Math.ceil(seconds / 60), 'minute'];
  return `try again in ${n} ${unit}${n === 1 ? '' : 's'}`;
}

export function formatApiErrorForUser(err: unknown): {
  message: string;
  isRateLimitOrCapacity: boolean;
} {
  if (err instanceof ApiHttpError && (err.status === 429 || err.status === 503)) {
    const base = err.message.trim() || `Request failed with status ${err.status}`;
    if (
      err.code !== 'PER_IP_WORKSPACE_LIMIT' &&
      err.code !== 'DB_RESTARTING' &&
      err.retryAfterSec !== undefined &&
      err.retryAfterSec > 0
    ) {
      const retryPhrase = formatRetryAfter(err.retryAfterSec);
      const separator = /[.!?]$/.test(base) ? ' ' : '. ';
      return {
        message: `${base}${separator}Please ${retryPhrase}.`,
        isRateLimitOrCapacity: true,
      };
    }
    return {
      message: base,
      isRateLimitOrCapacity: true,
    };
  }
  const message = err instanceof Error && err.message ? err.message : 'Unexpected error';
  return {
    message,
    isRateLimitOrCapacity: false,
  };
}
