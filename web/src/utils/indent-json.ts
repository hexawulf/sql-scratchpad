/**
 * Indents a JSON object or array without changing a value. JSON.parse would round big numbers.
 * Returns null if the text is not a JSON object or array.
 */
export function indentJson(text: string): string | null {
  const source = text.trim();
  if (!/^[[{]/.test(source)) return null;
  try {
    JSON.parse(source);
  } catch {
    return null;
  }
  let out = '';
  let depth = 0;
  const tokens = source.match(/"(?:[^"\\]|\\.)*"|[[\]{},:]|[^\s[\]{},:"]+/g) ?? [];
  tokens.forEach((token, i) => {
    const line = (): string => `\n${'  '.repeat(depth)}`;
    if (token === '{' || token === '[') {
      depth += 1;
      out += token;
      if (!/^[\]}]$/.test(tokens[i + 1] ?? '')) out += line();
    } else if (token === '}' || token === ']') {
      depth -= 1;
      if (!/^[[{]$/.test(tokens[i - 1] ?? '')) out += line();
      out += token;
    } else if (token === ',') out += token + line();
    else out += token === ':' ? ': ' : token;
  });
  return out;
}
