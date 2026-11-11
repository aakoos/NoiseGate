/**
 * Streaming tar reader (ustar, pax and GNU long names), just enough for GitHub archives.
 *
 * Entries the caller does not want are skipped without being buffered, so a large
 * repository costs time but not memory.
 */

const BLOCK = 512;

function createReader(iterable) {
  const iterator = iterable[Symbol.asyncIterator]();
  let buffer = Buffer.alloc(0);
  let ended = false;

  async function pull() {
    const { value, done } = await iterator.next();
    if (done) {
      ended = true;
      return false;
    }
    buffer = buffer.length ? Buffer.concat([buffer, value]) : Buffer.from(value.buffer, value.byteOffset, value.length);
    return true;
  }

  return {
    /** Exactly n bytes, or null at end of stream. */
    async read(n) {
      while (buffer.length < n && !ended) await pull();
      if (buffer.length < n) return null;
      const out = buffer.subarray(0, n);
      buffer = buffer.subarray(n);
      return out;
    },
    async skip(n) {
      let left = n;
      while (left > 0) {
        if (!buffer.length && !(await pull())) return;
        const take = Math.min(left, buffer.length);
        buffer = buffer.subarray(take);
        left -= take;
      }
    },
  };
}

function cstring(block, start, length) {
  const slice = block.subarray(start, start + length);
  const end = slice.indexOf(0);
  return slice.toString('utf8', 0, end === -1 ? length : end);
}

function parseOctal(block, start, length) {
  const text = cstring(block, start, length).trim();
  return text ? parseInt(text, 8) || 0 : 0;
}

/** pax records look like "27 path=some/long/name\n". */
function parsePax(body) {
  const records = {};
  let offset = 0;
  while (offset < body.length) {
    const space = body.indexOf(32, offset);
    if (space === -1) break;
    const length = Number(body.toString('utf8', offset, space));
    if (!Number.isInteger(length) || length <= 0) break;
    const record = body.toString('utf8', space + 1, offset + length - 1);
    const eq = record.indexOf('=');
    if (eq !== -1) records[record.slice(0, eq)] = record.slice(eq + 1);
    offset += length;
  }
  return records;
}

/**
 * @param {AsyncIterable<Uint8Array>} chunks  the uncompressed tar stream
 * @param {(path: string, size: number) => boolean} want  which regular files to read
 * @yields {{ type: 'global', pax: object } | { type: 'file', path: string, size: number, data: Buffer }}
 */
export async function* untar(chunks, want = () => true) {
  const reader = createReader(chunks);
  let longName = null;
  let paxPath = null;

  for (;;) {
    const header = await reader.read(BLOCK);
    if (!header || header.every((byte) => byte === 0)) return;

    const size = parseOctal(header, 124, 12);
    const padded = Math.ceil(size / BLOCK) * BLOCK;
    const type = header[156] === 0 ? '0' : String.fromCharCode(header[156]);

    if (type === 'x' || type === 'g' || type === 'L') {
      const data = await reader.read(padded);
      if (!data) return;
      const body = data.subarray(0, size);
      if (type === 'L') {
        longName = cstring(body, 0, body.length);
      } else {
        const pax = parsePax(body);
        if (type === 'g') yield { type: 'global', pax };
        else if (pax.path) paxPath = pax.path;
      }
      continue;
    }

    let name = cstring(header, 0, 100);
    const prefix = cstring(header, 257, 5) === 'ustar' ? cstring(header, 345, 155) : '';
    if (prefix) name = `${prefix}/${name}`;
    const path = paxPath ?? longName ?? name;
    paxPath = null;
    longName = null;

    if (type === '0' && want(path, size)) {
      const data = await reader.read(padded);
      if (!data) return;
      yield { type: 'file', path, size, data: data.subarray(0, size) };
    } else {
      await reader.skip(padded);
    }
  }
}
