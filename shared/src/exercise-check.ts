import type { ColumnMeta } from './index.js';

interface SubtleLike {
  digest(alg: string, data: Uint8Array): Promise<ArrayBuffer>;
}
interface GlobalEnv {
  TextEncoder: new () => { encode(input: string): Uint8Array };
  btoa: (bin: string) => string;
  crypto?: {
    subtle?: SubtleLike;
    getRandomValues?: (arr: Uint8Array) => Uint8Array;
  };
}

const env = globalThis as unknown as GlobalEnv;
const enc = new env.TextEncoder();
const PLAIN = /^-?(?:0|[1-9]\d*)(?:\.\d+)?$/;
const NUMERIC = /^(TINY|SHORT|LONG|LONGLONG|INT24|NEWDECIMAL|DECIMAL|FLOAT|DOUBLE|YEAR)\b/i;
const DIGITS = 4;

export interface ResultFingerprint {
  cols: number;
  rows: number;
  set: string;
  seq: string;
}

export interface ExerciseTarget {
  cols: number;
  rows: number;
  set: string;
  seq?: string;
}

export interface ExerciseVerdict {
  status: 'correct' | 'wrong' | 'incomplete';
  message: string;
}

export function hasWebCrypto(): boolean {
  return typeof env.crypto?.subtle?.digest === 'function';
}

function bytesToBase64Url(bytes: Uint8Array): string {
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]!);
  return env.btoa(bin).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
}

export function makeExerciseSalt(): string {
  const buf = new Uint8Array(12);
  env.crypto!.getRandomValues!(buf);
  return bytesToBase64Url(buf);
}

async function sha256Short(text: string): Promise<string> {
  const digest = await env.crypto!.subtle!.digest('SHA-256', enc.encode(text));
  return bytesToBase64Url(new Uint8Array(digest, 0, 16));
}

/** 1.5e-7 as 0.00000015: a DOUBLE and a DECIMAL with the same value look different as text. */
function withoutExponent(s: string): string {
  const [, sign, int, frac = '', exp] = /^(-?)(\d)(?:\.(\d+))?e([+-]?\d+)$/i.exec(s) ?? [];
  if (int === undefined) return s;
  const digits = int + frac;
  const point = 1 + Number(exp);
  if (point <= 0) return `${sign}0.${'0'.repeat(-point)}${digits}`;
  if (point >= digits.length) return sign + digits + '0'.repeat(point - digits.length);
  return `${sign}${digits.slice(0, point)}.${digits.slice(point)}`;
}

function normalizeNumber(text: string): string {
  const s = withoutExponent(text);
  if (!PLAIN.test(s)) {
    const n = Number(s);
    return Number.isFinite(n) ? `n${String(Number(n.toPrecision(12)))}` : `s${s}`;
  }
  const neg = s.startsWith('-');
  const [i = '0', f = ''] = s.replace('-', '').split('.');
  let v = BigInt(i + f.slice(0, DIGITS).padEnd(DIGITS, '0'));
  if ((f[DIGITS] ?? '0') >= '5') v += 1n;
  const t = v.toString().padStart(DIGITS + 1, '0');
  const out = `${t.slice(0, -DIGITS)}.${t.slice(-DIGITS)}`.replace(/\.?0+$/, '');
  return `n${neg && out !== '0' ? '-' : ''}${out}`;
}

export function normalizeCell(v: unknown, type: string): string {
  if (v === null || v === undefined) return '0';
  const s = typeof v === 'object' ? JSON.stringify(v) : String(v);
  if (NUMERIC.test(type) || PLAIN.test(s)) return normalizeNumber(s);
  return `s${s.normalize('NFC').replace(/^(\d{4}-\d\d-\d\d) 00:00:00(?:\.0+)?$/, '$1')}`;
}

export async function fingerprintResult(
  columns: ColumnMeta[],
  rows: unknown[][],
  salt: string,
): Promise<ResultFingerprint> {
  const lines = rows.map((r) => JSON.stringify(columns.map((c, i) => normalizeCell(r[i], c.type))));
  const hashAll = (items: string[]) => sha256Short(JSON.stringify([salt, columns.length, items]));
  return {
    cols: columns.length,
    rows: rows.length,
    seq: await hashAll(lines),
    set: await hashAll([...lines].sort()),
  };
}

export function judgeExerciseResult(
  want: ExerciseTarget,
  got: ResultFingerprint,
  ordered: boolean,
): ExerciseVerdict {
  if (got.cols !== want.cols) {
    const colWord = got.cols === 1 ? 'column' : 'columns';
    return {
      status: 'wrong',
      message: `Your result has ${got.cols} ${colWord}, expected ${want.cols}.`,
    };
  }
  if (got.rows !== want.rows) {
    const rowWord = got.rows === 1 ? 'row' : 'rows';
    return {
      status: 'wrong',
      message: `Your result has ${got.rows} ${rowWord}, expected ${want.rows}.`,
    };
  }
  if (got.set !== want.set) {
    return {
      status: 'wrong',
      message: 'The number of rows is right, but some values differ.',
    };
  }
  if (ordered && want.seq !== undefined && got.seq !== want.seq) {
    return {
      status: 'wrong',
      message: 'The rows are right, but the order is not.',
    };
  }
  return { status: 'correct', message: 'Correct.' };
}
