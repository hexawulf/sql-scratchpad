import { describe, expect, it } from 'vitest';
import {
  WORKSPACE_COOKIE_NAME,
  buildWorkspaceCookieClearHeader,
  buildWorkspaceCookieHeader,
  generateWorkspaceCookieKey,
  readWorkspaceCookie,
  signWorkspaceId,
  verifyWorkspaceCookie,
} from './workspace-cookie.js';

describe('workspace ownership cookie (AUTHZ-001)', () => {
  it('generates a 32-byte key', () => {
    expect(generateWorkspaceCookieKey()).toHaveLength(32);
  });

  it('signs a wsId as base64url HMAC-SHA256 (43 chars, no padding/url-unsafe chars)', () => {
    const key = generateWorkspaceCookieKey();
    const sig = signWorkspaceId(key, 'abcdefgh');
    expect(sig).toHaveLength(43);
    expect(sig).toMatch(/^[A-Za-z0-9_-]+$/);
  });

  it('produces a stable signature for the same key and wsId, and different per wsId', () => {
    const key = generateWorkspaceCookieKey();
    expect(signWorkspaceId(key, 'wsalpha1')).toBe(signWorkspaceId(key, 'wsalpha1'));
    expect(signWorkspaceId(key, 'wsalpha1')).not.toBe(signWorkspaceId(key, 'wsbeta22'));
  });

  it('produces different signatures under different keys', () => {
    const a = signWorkspaceId(generateWorkspaceCookieKey(), 'wsalpha1');
    const b = signWorkspaceId(generateWorkspaceCookieKey(), 'wsalpha1');
    expect(a).not.toBe(b);
  });

  describe('verifyWorkspaceCookie (timing-safe)', () => {
    const key = generateWorkspaceCookieKey();
    const wsId = 'wsownerx';
    const good = signWorkspaceId(key, wsId);

    it('accepts the correct cookie', () => {
      expect(verifyWorkspaceCookie(key, wsId, good)).toBe(true);
    });

    it('rejects a missing cookie', () => {
      expect(verifyWorkspaceCookie(key, wsId, undefined)).toBe(false);
      expect(verifyWorkspaceCookie(key, wsId, '')).toBe(false);
    });

    it("rejects another workspace's cookie", () => {
      const other = signWorkspaceId(key, 'wsotherx');
      expect(verifyWorkspaceCookie(key, wsId, other)).toBe(false);
    });

    it('rejects a cookie signed with a different key', () => {
      const foreign = signWorkspaceId(generateWorkspaceCookieKey(), wsId);
      expect(verifyWorkspaceCookie(key, wsId, foreign)).toBe(false);
    });

    it('rejects a truncated or garbage value of the wrong length without throwing', () => {
      expect(verifyWorkspaceCookie(key, wsId, good.slice(0, 20))).toBe(false);
      expect(verifyWorkspaceCookie(key, wsId, `${good}x`)).toBe(false);
      expect(verifyWorkspaceCookie(key, wsId, 'not-base64url!!')).toBe(false);
    });
  });

  describe('buildWorkspaceCookieHeader', () => {
    it('sets HttpOnly, SameSite=Strict, Path=/api/workspaces/<wsId> and a bounded Max-Age, Secure over HTTPS', () => {
      const header = buildWorkspaceCookieHeader('VALUE', {
        wsId: 'abcdefghijklmnopqrstuvwxyz',
        secure: true,
        maxAgeMs: 12 * 60 * 60 * 1000,
      });
      expect(header).toContain(`${WORKSPACE_COOKIE_NAME}=VALUE`);
      expect(header).toContain('Path=/api/workspaces/abcdefghijklmnopqrstuvwxyz;');
      expect(header).toContain('HttpOnly');
      expect(header).toContain('SameSite=Strict');
      expect(header).toContain('Max-Age=43200');
      expect(header).toContain('Secure');
    });

    it('omits Secure over plain HTTP (LAN self-hosting)', () => {
      const header = buildWorkspaceCookieHeader('VALUE', {
        wsId: 'abcdefghijklmnopqrstuvwxyz',
        secure: false,
        maxAgeMs: 12 * 60 * 60 * 1000,
      });
      expect(header).not.toContain('Secure');
      expect(header).toContain('HttpOnly');
      expect(header).toContain('SameSite=Strict');
    });

    it('never sets a Max-Age beyond the given absolute lifetime', () => {
      const maxAgeMs = 3_600_000; // 1 h
      const header = buildWorkspaceCookieHeader('V', { wsId: 'w', secure: false, maxAgeMs });
      const m = /Max-Age=(\d+)/.exec(header);
      expect(m).not.toBeNull();
      expect(Number(m![1])).toBeLessThanOrEqual(maxAgeMs / 1000);
    });
  });

  describe('buildWorkspaceCookieClearHeader', () => {
    it('expires the cookie of exactly that workspace (same name and path, Max-Age=0)', () => {
      const header = buildWorkspaceCookieClearHeader('abcdefghijklmnopqrstuvwxyz', true);
      expect(header.startsWith(`${WORKSPACE_COOKIE_NAME}=;`)).toBe(true);
      expect(header).toContain('Path=/api/workspaces/abcdefghijklmnopqrstuvwxyz;');
      expect(header).toContain('Max-Age=0');
      expect(header).toContain('Secure');
      expect(buildWorkspaceCookieClearHeader('w', false)).not.toContain('Secure');
    });
  });

  describe('readWorkspaceCookie', () => {
    it('extracts the cookie value from a Cookie header among others', () => {
      expect(readWorkspaceCookie(`a=1; ${WORKSPACE_COOKIE_NAME}=xyz; b=2`)).toBe('xyz');
      expect(readWorkspaceCookie(`${WORKSPACE_COOKIE_NAME}=solo`)).toBe('solo');
    });

    it('returns undefined when absent or empty', () => {
      expect(readWorkspaceCookie(undefined)).toBeUndefined();
      expect(readWorkspaceCookie('')).toBeUndefined();
      expect(readWorkspaceCookie('other=1; another=2')).toBeUndefined();
    });
  });
});
