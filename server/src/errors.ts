import type { FastifyError, FastifyReply, FastifyRequest } from 'fastify';
import type { ApiErrorResponse } from '@sql-scratchpad/shared';

export const DB_RESTARTING_MESSAGE =
  'The database is restarting. Your tables are kept. Try again in a few seconds.';
export const DB_RESTARTING_MID_STMT_MESSAGE =
  'The database is restarting. Your tables are kept. Try again in a few seconds. It is not known whether the last statement was carried out.';

const DB_RESTART_CODES = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'EPIPE',
  'ETIMEDOUT',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'PROTOCOL_CONNECTION_LOST',
  'PROTOCOL_ENQUEUE_AFTER_FATAL_ERROR',
  'PROTOCOL_ENQUEUE_AFTER_QUIT',
  'PROTOCOL_PACKETS_OUT_OF_ORDER',
  'PROTOCOL_SEQUENCE_TIMEOUT',
  'HANDSHAKE_INACTIVITY_TIMEOUT',
  'ER_SERVER_SHUTDOWN',
  'CR_SERVER_GONE_ERROR',
  'CR_SERVER_LOST',
]);

const DB_RESTART_ERRNOS = new Set([1053, 2002, 2003, 2006, 2013]);

export function isDbRestartError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as {
    code?: unknown;
    errno?: unknown;
    message?: unknown;
    sqlState?: unknown;
    cause?: unknown;
    errors?: unknown;
  };
  if (typeof e.errno === 'number' && e.errno === 1317) return false;
  // An answer of the server: a visitor can choose its text with a table name, and its number, from
  // which the driver makes the code, with SIGNAL.
  if (typeof e.sqlState === 'string' && e.sqlState !== '') {
    return e.sqlState === '08S01' && e.errno === 1053;
  }
  if (typeof e.code === 'string' && DB_RESTART_CODES.has(e.code)) return true;
  if (typeof e.errno === 'number' && DB_RESTART_ERRNOS.has(e.errno)) return true;
  if (
    typeof e.message === 'string' &&
    /Can't add new command when connection is in closed state|Server shutdown in progress|Connection lost: The server closed the connection/i.test(
      e.message,
    )
  ) {
    return true;
  }
  if (Array.isArray(e.errors) && e.errors.some((sub) => isDbRestartError(sub))) return true;
  if (e.cause && isDbRestartError(e.cause)) return true;
  return false;
}

export function dbRestartingError(midStatement = false): ApiError {
  return new ApiError(
    503,
    'DB_RESTARTING',
    midStatement ? DB_RESTARTING_MID_STMT_MESSAGE : DB_RESTARTING_MESSAGE,
    3,
  );
}

export class ApiError extends Error {
  readonly statusCode: number;
  readonly code: string;
  readonly retryAfterSec?: number;

  constructor(statusCode: number, code: string, message: string, retryAfterSec?: number) {
    super(message);
    this.name = 'ApiError';
    this.statusCode = statusCode;
    this.code = code;
    this.retryAfterSec = retryAfterSec;
  }
}

export function formatApiError(code: string, message: string): ApiErrorResponse {
  return { error: { code, message } };
}

export function fastifyErrorHandler(
  err: FastifyError | ApiError | Error,
  req: FastifyRequest,
  reply: FastifyReply,
): void {
  if (err instanceof ApiError) {
    if (err.statusCode === 403) {
      req.log.warn({ event: 'authz.forbidden', code: err.code }, 'Forbidden request');
    } else if (err.statusCode === 429) {
      req.log.warn(
        { event: 'rate_limited', code: err.code, retryAfterSec: err.retryAfterSec },
        'Client rate or quota limit exceeded',
      );
    } else if (err.code === 'DB_RESTARTING') {
      req.log.warn({ event: 'db.restarting', code: err.code }, 'Database restarting');
    }
    if (err.retryAfterSec !== undefined) {
      void reply.header('Retry-After', String(err.retryAfterSec));
    }
    void reply.code(err.statusCode).send(formatApiError(err.code, err.message));
    return;
  }

  const fastifyErr = err as FastifyError;
  if (fastifyErr.validation) {
    void reply
      .code(400)
      .send(formatApiError('VALIDATION_ERROR', fastifyErr.message || 'Invalid request'));
    return;
  }

  if (fastifyErr.statusCode === 413 || fastifyErr.code === 'FST_ERR_CTP_BODY_TOO_LARGE') {
    const isImport = req.url.includes('/import');
    void reply
      .code(413)
      .send(
        formatApiError(
          'PAYLOAD_TOO_LARGE',
          isImport ? 'Request body exceeds 6 MB limit' : 'Request body exceeds 256 KB limit',
        ),
      );
    return;
  }

  if (fastifyErr.statusCode === 429) {
    req.log.warn({ event: 'rate_limited', code: 'RATE_LIMITED' }, 'Rate limit exceeded');
    void reply
      .code(429)
      .send(formatApiError('RATE_LIMITED', fastifyErr.message || 'Too many requests'));
    return;
  }

  if (fastifyErr.statusCode && fastifyErr.statusCode >= 400 && fastifyErr.statusCode < 500) {
    void reply
      .code(fastifyErr.statusCode)
      .send(formatApiError(fastifyErr.code || 'BAD_REQUEST', fastifyErr.message));
    return;
  }

  if (isDbRestartError(err)) {
    req.log.warn(
      { event: 'db.restarting', code: (err as { code?: string }).code },
      'Database connection unavailable during restart',
    );
    void reply.header('Retry-After', '3');
    void reply.code(503).send(formatApiError('DB_RESTARTING', DB_RESTARTING_MESSAGE));
    return;
  }

  req.log.error({ err }, 'Unhandled server error');
  void reply.code(500).send(formatApiError('INTERNAL_ERROR', 'Internal server error'));
}
