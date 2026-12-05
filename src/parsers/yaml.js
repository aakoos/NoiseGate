/**
 * A small YAML reader for the subset lockfiles use: block mappings and sequences,
 * plain and quoted scalars, and one-line flow collections ({a: b}, [x, y]).
 * Anchors, tags and multi-line scalars are not supported; lockfiles do not use them.
 *
 * Scalars stay strings (lockfileVersion 5.10 must not become 5.1), except
 * true, false and null.
 */

export class YamlError extends Error {
  constructor(message, line) {
    super(line ? `line ${line}: ${message}` : message);
    this.line = line;
  }
}

function plainValue(text) {
  if (text === 'true') return true;
  if (text === 'false') return false;
  if (text === 'null' || text === '~' || text === '') return null;
  return text;
}

/** Reads a quoted scalar starting at text[start]; returns [value, indexAfter]. */
function readQuoted(text, start, line) {
  const quote = text[start];
  let out = '';
  let i = start + 1;
  while (i < text.length) {
    const ch = text[i];
    if (quote === "'") {
      if (ch === "'") {
        if (text[i + 1] === "'") {
          out += "'";
          i += 2;
          continue;
        }
        return [out, i + 1];
      }
      out += ch;
      i++;
      continue;
    }
    if (ch === '\\') {
      const next = text[i + 1];
      const map = { n: '\n', t: '\t', '"': '"', '\\': '\\', '/': '/', r: '\r', 0: '\0' };
      if (next in map) {
        out += map[next];
        i += 2;
        continue;
      }
      if (next === 'u') {
        out += String.fromCharCode(parseInt(text.slice(i + 2, i + 6), 16));
        i += 6;
        continue;
      }
      out += next ?? '';
      i += 2;
      continue;
    }
    if (ch === '"') return [out, i + 1];
    out += ch;
    i++;
  }
  throw new YamlError('unterminated quoted string', line);
}

/** One-line flow collection: {a: 1, b: [x, y]}. */
function readFlow(text, line) {
  let i = 0;
  const skip = () => {
    while (text[i] === ' ' || text[i] === '\t') i++;
  };
  const scalar = (stops) => {
    skip();
    if (text[i] === '"' || text[i] === "'") {
      const [value, next] = readQuoted(text, i, line);
      i = next;
      return value;
    }
    if (text[i] === '{' || text[i] === '[') return value();
    let start = i;
    while (i < text.length && !stops.includes(text[i])) {
      if (text[i] === ':' && stops.includes(':') && (text[i + 1] === ' ' || text[i + 1] === ',' || text[i + 1] === '}')) break;
      i++;
    }
    return plainValue(text.slice(start, i).trim());
  };
  const value = () => {
    skip();
    const open = text[i];
    if (open === '{') {
      i++;
      const obj = {};
      for (;;) {
        skip();
        if (text[i] === '}') {
          i++;
          return obj;
        }
        const key = scalar([':', ',', '}']);
        skip();
        let val = null;
        if (text[i] === ':') {
          i++;
          val = scalar([',', '}']);
        }
        obj[String(key)] = val;
        skip();
        if (text[i] === ',') i++;
        else if (text[i] !== '}') throw new YamlError('bad flow mapping', line);
      }
    }
    if (open === '[') {
      i++;
      const arr = [];
      for (;;) {
        skip();
        if (text[i] === ']') {
          i++;
          return arr;
        }
        arr.push(scalar([',', ']']));
        skip();
        if (text[i] === ',') i++;
        else if (text[i] !== ']') throw new YamlError('bad flow sequence', line);
      }
    }
    return scalar([]);
  };
  const result = value();
  skip();
  if (i < text.length) throw new YamlError('unexpected text after flow collection', line);
  return result;
}

function inlineValue(raw, line) {
  const text = raw.trim();
  if (text === '') return null;
  if (text[0] === '"' || text[0] === "'") {
    const [value, next] = readQuoted(text, 0, line);
    if (text.slice(next).trim() && !text.slice(next).trim().startsWith('#')) {
      throw new YamlError('unexpected text after quoted string', line);
    }
    return value;
  }
  if (text[0] === '{' || text[0] === '[') return readFlow(text, line);
  if (text[0] === '|' || text[0] === '>' || text[0] === '&' || text[0] === '*' || text[0] === '!') {
    throw new YamlError(`unsupported YAML feature "${text[0]}"`, line);
  }
  const comment = text.indexOf(' #');
  return plainValue(comment === -1 ? text : text.slice(0, comment).trimEnd());
}

/** Splits "key: value" into [key, rest]; rest is null when there is no separator. */
function splitKey(text, line) {
  if (text[0] === '"' || text[0] === "'") {
    const [key, next] = readQuoted(text, 0, line);
    if (text[next] !== ':' || (text.length > next + 1 && text[next + 1] !== ' ')) return [null, null];
    return [key, text.slice(next + 1)];
  }
  const sep = text.indexOf(': ');
  if (sep !== -1) return [text.slice(0, sep), text.slice(sep + 1)];
  if (text.endsWith(':')) return [text.slice(0, -1), ''];
  return [null, null];
}

function tokenize(text) {
  const docs = [[]];
  const lines = text.replace(/^﻿/, '').split(/\r?\n/);
  lines.forEach((raw, idx) => {
    if (/^---\s*$/.test(raw)) {
      if (docs[docs.length - 1].length) docs.push([]);
      return;
    }
    if (/^\.\.\.\s*$/.test(raw)) return;
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith('#')) return;
    const indent = raw.length - raw.trimStart().length;
    if (raw.slice(0, indent).includes('\t')) throw new YamlError('tabs are not allowed for indentation', idx + 1);
    docs[docs.length - 1].push({ indent, text: raw.trimEnd().slice(indent), line: idx + 1 });
  });
  return docs;
}

function parseDocument(lines) {
  let pos = 0;

  function block(indent) {
    const first = lines[pos];
    if (first.text === '-' || first.text.startsWith('- ')) return sequence(indent);
    return mapping(indent);
  }

  function nested(parentIndent, allowSameIndentSeq) {
    const next = lines[pos];
    if (!next) return null;
    if (next.indent > parentIndent) return block(next.indent);
    if (allowSameIndentSeq && next.indent === parentIndent && (next.text === '-' || next.text.startsWith('- '))) {
      return sequence(parentIndent);
    }
    return null;
  }

  function mapping(indent) {
    const obj = {};
    while (pos < lines.length) {
      const cur = lines[pos];
      if (cur.indent < indent) break;
      if (cur.indent > indent) throw new YamlError('unexpected indentation', cur.line);
      if (cur.text === '-' || cur.text.startsWith('- ')) break;
      const [key, rest] = splitKey(cur.text, cur.line);
      if (key === null) throw new YamlError('expected "key: value"', cur.line);
      pos++;
      obj[key] = rest.trim() === '' ? nested(indent, true) : inlineValue(rest, cur.line);
    }
    return obj;
  }

  function sequence(indent) {
    const arr = [];
    while (pos < lines.length) {
      const cur = lines[pos];
      if (cur.indent !== indent || !(cur.text === '-' || cur.text.startsWith('- '))) break;
      const body = cur.text.slice(1);
      const innerIndent = indent + 1 + (body.length - body.trimStart().length);
      const content = body.trim();
      if (!content) {
        pos++;
        arr.push(nested(indent, false));
        continue;
      }
      const [key] = content[0] === '{' || content[0] === '[' ? [null] : splitKey(content, cur.line);
      if (key !== null) {
        // "- key: value" starts a mapping whose first line is this one.
        lines[pos] = { indent: innerIndent, text: content, line: cur.line };
        arr.push(mapping(innerIndent));
        continue;
      }
      pos++;
      arr.push(inlineValue(content, cur.line));
    }
    return arr;
  }

  if (!lines.length) return null;
  const value = block(lines[0].indent);
  if (pos < lines.length) throw new YamlError('unexpected indentation', lines[pos].line);
  return value;
}

/** Every document in the text, in order. */
export function parseYamlDocuments(text) {
  return tokenize(text).map(parseDocument);
}

export function parseYaml(text) {
  const docs = parseYamlDocuments(text);
  return docs[docs.length - 1] ?? null;
}
