import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

/**
 * Workspace ownership cookie (AUTHZ-001).
 *
 * Binds a workspace to the browser that created it with an HttpOnly cookie whose
 * value is an HMAC of the wsId under a per-process signing key. The key is generated
 * once at app start and kept in memory only: a restart loses it, but a restart also
 * drops every in-memory workspace and the janitor removes every orphaned ws_* database
 * and user, so there is nothing for a stale cookie to unlock.
 */

export const WORKSPACE_COOKIE_NAME = 'sqlsp_ws';

/**
 * Each workspace gets its own cookie, scoped to its own path. The browser then sends only
 * the matching cookie to /api/workspaces/<wsId>/..., and creating a second workspace (a
 * second tab) never overwrites the first one's cookie.
 */
export function workspaceCookiePath(wsId: string): string {
  return `/api/workspaces/${wsId}`;
}

/** 32 random bytes, generated at app start, in memory only. No env var, no file. */
export function generateWorkspaceCookieKey(): Buffer {
  return randomBytes(32);
}

/** base64url(HMAC-SHA256(key, wsId)). */
export function signWorkspaceId(key: Buffer, wsId: string): string {
  return createHmac('sha256', key).update(wsId, 'utf8').digest('base64url');
}

/**
 * Timing-safe comparison of a presented cookie value against the expected signature
 * for a wsId. Returns false for any missing/malformed input without leaking length.
 */
export function verifyWorkspaceCookie(
  key: Buffer,
  wsId: string,
  presented: string | undefined,
): boolean {
  if (typeof presented !== 'string' || presented.length === 0) {
    return false;
  }
  const expected = signWorkspaceId(key, wsId);
  // base64url of a SHA-256 digest is always 43 chars; a length mismatch cannot match,
  // and timingSafeEqual requires equal-length buffers.
  const presentedBuf = Buffer.from(presented, 'utf8');
  const expectedBuf = Buffer.from(expected, 'utf8');
  if (presentedBuf.length !== expectedBuf.length) {
    return false;
  }
  return timingSafeEqual(presentedBuf, expectedBuf);
}

export interface BuildCookieOptions {
  /** The workspace the cookie belongs to; sets Path=/api/workspaces/<wsId>. */
  wsId: string;
  /** Emit the Secure attribute (HTTPS requests only). */
  secure: boolean;
  /** Absolute workspace lifetime in ms; Max-Age never exceeds it. */
  maxAgeMs: number;
}

/**
 * Build a Set-Cookie header value for the workspace cookie.
 * HttpOnly; SameSite=Strict; Path=/api/workspaces/<wsId>; Secure only over HTTPS.
 */
export function buildWorkspaceCookieHeader(value: string, options: BuildCookieOptions): string {
  const maxAgeSec = Math.max(0, Math.floor(options.maxAgeMs / 1000));
  const parts = [
    `${WORKSPACE_COOKIE_NAME}=${value}`,
    `Path=${workspaceCookiePath(options.wsId)}`,
    'HttpOnly',
    'SameSite=Strict',
    `Max-Age=${maxAgeSec}`,
  ];
  if (options.secure) {
    parts.push('Secure');
  }
  return parts.join('; ');
}

/**
 * Set-Cookie value that removes a workspace's cookie (same name and path, Max-Age=0).
 * Sent when the workspace is closed or deleted, so cookies do not pile up.
 */
export function buildWorkspaceCookieClearHeader(wsId: string, secure: boolean): string {
  const parts = [
    `${WORKSPACE_COOKIE_NAME}=`,
    `Path=${workspaceCookiePath(wsId)}`,
    'HttpOnly',
    'SameSite=Strict',
    'Max-Age=0',
  ];
  if (secure) {
    parts.push('Secure');
  }
  return parts.join('; ');
}

/**
 * Read the workspace cookie value from a raw Cookie request header.
 * Returns undefined when the header or the cookie is absent.
 */
export function readWorkspaceCookie(cookieHeader: string | undefined): string | undefined {
  if (typeof cookieHeader !== 'string' || cookieHeader.length === 0) {
    return undefined;
  }
  for (const pair of cookieHeader.split(';')) {
    const eq = pair.indexOf('=');
    if (eq === -1) continue;
    const name = pair.slice(0, eq).trim();
    if (name === WORKSPACE_COOKIE_NAME) {
      return pair.slice(eq + 1).trim();
    }
  }
  return undefined;
}
