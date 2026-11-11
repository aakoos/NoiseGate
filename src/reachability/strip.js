/**
 * Blanks out comments (and, in a second view, string and regex contents) of
 * JavaScript / TypeScript source while keeping every offset and line break in place.
 *
 * Not a parser: just enough of a tokenizer that a `require('x')` inside a comment
 * or a glob such as 'src/**' + '/*.js' inside a string cannot derail the import scanner.
 */

const REGEX_PREV_CHARS = new Set([...'(,=:[!&|?{};+-*%<>~^']);
const REGEX_PREV_WORDS = new Set([
  'return', 'typeof', 'case', 'in', 'of', 'do', 'else', 'void', 'delete', 'throw', 'new', 'yield', 'await', 'instanceof',
]);
const WORD = /[\w$]/;

const blank = (s) => s.replace(/[^\n\r]/g, ' ');

/** Can a `/` at position i start a regex literal (as opposed to a division)? */
function regexAllowed(src, i) {
  let j = i - 1;
  while (j >= 0 && (src[j] === ' ' || src[j] === '\t' || src[j] === '\n' || src[j] === '\r')) j--;
  if (j < 0) return true;
  if (REGEX_PREV_CHARS.has(src[j])) return true;
  if (!WORD.test(src[j])) return false;
  let k = j;
  while (k >= 0 && WORD.test(src[k])) k--;
  return REGEX_PREV_WORDS.has(src.slice(k + 1, j + 1));
}

/** Index just past the regex literal starting at i, or -1 if it does not close on this line. */
function scanRegex(src, i) {
  let inClass = false;
  for (let j = i + 1; j < src.length; j++) {
    const c = src[j];
    if (c === '\n' || c === '\r') return -1;
    if (c === '\\') {
      j++;
    } else if (c === '[') {
      inClass = true;
    } else if (c === ']') {
      inClass = false;
    } else if (c === '/' && !inClass) {
      j++;
      while (j < src.length && /[a-z]/i.test(src[j])) j++;
      return j;
    }
  }
  return -1;
}

/** Quoted string starting at i. Unterminated strings end at the line break. */
function scanString(src, i) {
  const quote = src[i];
  for (let j = i + 1; j < src.length; j++) {
    const c = src[j];
    if (c === '\\') {
      j++;
    } else if (c === quote) {
      return { end: j + 1, closed: true };
    } else if (c === '\n' || c === '\r') {
      return { end: j, closed: false };
    }
  }
  return { end: src.length, closed: false };
}

function scanTemplateExpression(src, i) {
  let depth = 1;
  let j = i;
  while (j < src.length) {
    const c = src[j];
    if (c === '{') {
      depth++;
    } else if (c === '}') {
      depth--;
      if (depth === 0) return j + 1;
    } else if (c === '`') {
      j = scanTemplate(src, j);
      continue;
    } else if (c === '"' || c === "'") {
      j = scanString(src, j).end;
      continue;
    }
    j++;
  }
  return src.length;
}

/** Template literal starting at i, including nested `${ ... }` expressions. */
function scanTemplate(src, i) {
  let j = i + 1;
  while (j < src.length) {
    const c = src[j];
    if (c === '\\') {
      j += 2;
    } else if (c === '`') {
      return j + 1;
    } else if (c === '$' && src[j + 1] === '{') {
      j = scanTemplateExpression(src, j + 2);
    } else {
      j++;
    }
  }
  return src.length;
}

/**
 * @returns {{ noComments: string, codeOnly: string }}
 *   noComments - comments blanked, strings intact (import specifiers live in strings)
 *   codeOnly   - comments, quoted strings and regex literals blanked (for finding calls)
 * Template literals are kept in both views because they contain live code in `${}`.
 */
export function stripCode(src) {
  const n = src.length;
  const a = [];
  const b = [];
  let seg = 0;
  let i = 0;

  const flush = (end) => {
    if (end > seg) {
      const s = src.slice(seg, end);
      a.push(s);
      b.push(s);
    }
  };

  while (i < n) {
    const c = src.charCodeAt(i);

    if (c === 47 /* / */) {
      const d = src.charCodeAt(i + 1);
      if (d === 47) {
        flush(i);
        let j = src.indexOf('\n', i);
        if (j === -1) j = n;
        const spaces = ' '.repeat(j - i);
        a.push(spaces);
        b.push(spaces);
        i = seg = j;
        continue;
      }
      if (d === 42 /* * */) {
        flush(i);
        let j = src.indexOf('*/', i + 2);
        j = j === -1 ? n : j + 2;
        const blanked = blank(src.slice(i, j));
        a.push(blanked);
        b.push(blanked);
        i = seg = j;
        continue;
      }
      if (regexAllowed(src, i)) {
        const j = scanRegex(src, i);
        if (j !== -1) {
          flush(i);
          const literal = src.slice(i, j);
          a.push(literal);
          b.push(blank(literal));
          i = seg = j;
          continue;
        }
      }
      i++;
      continue;
    }

    if (c === 34 /* " */ || c === 39 /* ' */) {
      flush(i);
      const { end, closed } = scanString(src, i);
      const literal = src.slice(i, end);
      a.push(literal);
      b.push(closed ? literal[0] + blank(literal.slice(1, -1)) + literal[literal.length - 1] : literal[0] + blank(literal.slice(1)));
      i = seg = end;
      continue;
    }

    if (c === 96 /* ` */) {
      i = scanTemplate(src, i);
      continue;
    }

    i++;
  }

  flush(n);
  return { noComments: a.join(''), codeOnly: b.join('') };
}
