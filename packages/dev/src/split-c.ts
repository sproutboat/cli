/** One top-level piece of a C file. `body` is where its first `{` outside parentheses is (-1: none); `assigned`: it has a `=` before that. */
type Piece = { text: string; body: number; assigned: boolean };

const SPECIAL = /["'{}();=#]|\/[/*]/g;

/** The end of the string or character literal that opens at `at`. */
function literalEnd(source: string, at: number): number {
  let i = at + 1;
  while (i < source.length && source[i] !== source[at]) i += source[i] === "\\" ? 2 : 1;
  return i + 1;
}

function commentEnd(source: string, at: number): number {
  const close = source[at + 1] === "/" ? source.indexOf("\n", at) : source.indexOf("*/", at + 2) + 2;
  return close < 2 ? source.length : close;
}

function directiveEnd(source: string, at: number): number {
  let end = source.indexOf("\n", at);
  while (end > 0 && source[end - 1] === "\\") end = source.indexOf("\n", end + 1);
  return end < 0 ? source.length : end;
}

/** Cut a C file at its top level, or null when the end of a piece cannot be told. */
function topLevel(source: string): Piece[] | null {
  const pieces: Piece[] = [];
  let start = 0;
  let depth = 0;
  let body = -1;
  let assigned = false;
  const blankSince = (end: number) => source.slice(start, end).trim() === "";
  const begin = (at: number) => {
    start = at;
    body = -1;
    assigned = false;
  };
  const finish = (end: number) => {
    const lead = source.slice(start, end).search(/\S/);
    pieces.push({ text: source.slice(start + lead, end), body: body < 0 ? -1 : body - start - lead, assigned });
    begin(end);
  };
  SPECIAL.lastIndex = 0;
  for (let match = SPECIAL.exec(source); match !== null; match = SPECIAL.exec(source)) {
    const at = match.index;
    const token = match[0];
    if (token === '"' || token === "'") SPECIAL.lastIndex = literalEnd(source, at);
    else if (token === "//" || token === "/*") {
      SPECIAL.lastIndex = commentEnd(source, at);
      if (depth === 0 && blankSince(at)) begin(SPECIAL.lastIndex);
    } else if (token === "#") {
      SPECIAL.lastIndex = directiveEnd(source, at);
      if (depth > 0) continue;
      if (!blankSince(at)) return null;
      finish(SPECIAL.lastIndex);
    } else if (token === "{" || token === "(") {
      if (token === "{" && depth === 0 && body < 0) body = at;
      depth++;
    } else if (token === "}" || token === ")") {
      depth--;
      // A type or an initializer runs on to its `;`, a function ends here.
      if (token === "}" && depth === 0 && !assigned && /\)\s*$/.test(source.slice(start, body))) finish(at + 1);
    } else if (token === "=") assigned ||= depth === 0;
    else if (depth === 0) finish(at + 1);
  }
  return depth === 0 && blankSince(source.length) ? pieces : null;
}

/**
 * Where a piece may go: `header` pieces are repeated in every file, a `function` goes into one. Null: neither is safe, such as
 * data (two copies would be two objects) or a static function that is not inline.
 */
function placeOf(piece: Piece): "header" | "function" | null {
  const { text, body, assigned } = piece;
  // A macro can hide a function's static variable from the check below.
  if (/^#\s*define\b.*\bstatic\b/s.test(text)) return null;
  if (/^(?:#|typedef\b|_Static_assert\b)/.test(text)) return "header";
  if (assigned) return null;
  if (body < 0) {
    if (/^extern\b/.test(text)) return "header";
    // A prototype ends in `)`; a function pointer and an attribute on data have parentheses too.
    const prototype = /\)\s*;$/.test(text) && !/^[^(]*\(\s*\*/.test(text) && !/^(?:__asm__|asm)\b/.test(text);
    return prototype && !/\bstatic\b/.test(text) ? "header" : null;
  }
  const head = text.slice(0, body);
  if (!/\)\s*$/.test(head)) return null;
  if (!/\bstatic\b/.test(head)) return "function";
  return /\binline\b/.test(head) && !/\bstatic\b/.test(text.slice(body)) ? "header" : null;
}

/**
 * Split a C unit Porffor rendered into files of about `targetBytes` that compile side by side. Every file carries all
 * declarations, so only inlining across files is lost. A unit with anything this cannot place comes back whole.
 */
export function splitUnit(source: string, targetBytes: number): string[] {
  if (source.length <= targetBytes) return [source];
  const pieces = topLevel(source);
  if (pieces === null) return [source];
  const header: string[] = [];
  const files: string[][] = [[]];
  let size = 0;
  for (const piece of pieces) {
    const place = placeOf(piece);
    // The order of a directive and a function is lost once they are in different files.
    if (place === null || (piece.text.startsWith("#") && files[0]!.length > 0)) return [source];
    if (place === "header") {
      header.push(piece.text);
      continue;
    }
    if (size >= targetBytes) {
      files.push([]);
      size = 0;
    }
    files.at(-1)!.push(piece.text);
    size += piece.text.length;
  }
  return files.length === 1 ? [source] : files.map((functions) => `${[...header, ...functions].join("\n")}\n`);
}
