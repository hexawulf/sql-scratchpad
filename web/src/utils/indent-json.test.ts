import { describe, expect, it } from 'vitest';
import { indentJson } from './indent-json';

describe('indentJson', () => {
  it('keeps every digit and the text of strings', () => {
    expect(
      indentJson('{"id": 12345678901234567890, "p":1.10, "s":"a, {b: \\"c\\"}", "e":[], "o":{}}'),
    ).toBe(
      '{\n  "id": 12345678901234567890,\n  "p": 1.10,\n  "s": "a, {b: \\"c\\"}",\n  "e": [],\n  "o": {}\n}',
    );
    expect(indentJson('[1,[2]]')).toBe('[\n  1,\n  [\n    2\n  ]\n]');
  });

  it('returns null for text that is not a JSON object or array', () => {
    for (const text of ['12', '{a}', '[1', 'hello']) expect(indentJson(text)).toBeNull();
  });
});
