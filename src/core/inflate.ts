/**
 * Raw DEFLATE (RFC 1951) in plain JavaScript, for places that need the data
 * at once: browsers only inflate asynchronously (`DecompressionStream`).
 *
 * @module inflate
 */

const LENGTH_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LENGTH_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DISTANCE_BASE = [
  1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289,
  16385, 24577,
];
const DISTANCE_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
/** The order in which a dynamic block lists the lengths of its code-length codes. */
const CODE_LENGTH_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];
const MAX_BITS = 15;

/** A Huffman code as a table: the next 15 bits of input give `symbol << 4 | length`. */
type Code = { table: Uint16Array; bits: number };

function buildCode(lengths: Uint8Array): Code {
  const count = new Uint16Array(MAX_BITS + 1);
  let bits = 0;
  for (const length of lengths) {
    count[length]++;
    if (length > bits) bits = length;
  }
  count[0] = 0;
  const next = new Uint16Array(MAX_BITS + 2);
  let code = 0;
  for (let length = 1; length <= MAX_BITS; length++) {
    code = (code + count[length - 1]) << 1;
    if (code + count[length] > 1 << length) throw new Error("inflate: over-subscribed code");
    next[length] = code;
  }
  const table = new Uint16Array(1 << bits);
  for (let symbol = 0; symbol < lengths.length; symbol++) {
    const length = lengths[symbol];
    if (length === 0) continue;
    // Codes are stored with their first bit lowest.
    let reversed = 0;
    for (let c = next[length]++, i = 0; i < length; i++, c >>= 1) reversed = (reversed << 1) | (c & 1);
    for (let i = reversed; i < table.length; i += 1 << length) table[i] = (symbol << 4) | length;
  }
  return { table, bits };
}

let fixedCodes: [Code, Code] | null = null;
function getFixedCodes(): [Code, Code] {
  if (!fixedCodes) {
    const lengths = new Uint8Array(288).fill(8, 0, 144).fill(9, 144, 256).fill(7, 256, 280).fill(8, 280);
    fixedCodes = [buildCode(lengths), buildCode(new Uint8Array(30).fill(5))];
  }
  return fixedCodes;
}

/**
 * Inflates `data`. Throws when it is damaged or unpacks to more than
 * `maxBytes`: a few kilobytes can unpack to megabytes.
 */
export function inflateRaw(data: Uint8Array, maxBytes: number): Uint8Array {
  let out = new Uint8Array(Math.min(maxBytes, Math.max(1024, data.length * 4)));
  let size = 0;
  let position = 0;
  let buffer = 0;
  let available = 0;

  const reserve = (bytes: number) => {
    if (size + bytes <= out.length) return;
    if (size + bytes > maxBytes) throw new Error(`inflate: more than ${maxBytes} bytes`);
    const larger = new Uint8Array(Math.min(maxBytes, Math.max(size + bytes, out.length * 2)));
    larger.set(out.subarray(0, size));
    out = larger;
  };
  const readBits = (count: number): number => {
    while (available < count) {
      if (position >= data.length) throw new Error("inflate: unexpected end");
      buffer |= data[position++] << available;
      available += 8;
    }
    const value = buffer & ((1 << count) - 1);
    buffer >>>= count;
    available -= count;
    return value;
  };
  const readSymbol = ({ table, bits }: Code): number => {
    while (available < bits && position < data.length) {
      buffer |= data[position++] << available;
      available += 8;
    }
    const found = bits === 0 ? 0 : table[buffer & ((1 << bits) - 1)];
    const length = found & 15;
    // No such code, or one that needs bits beyond the end.
    if (length === 0 || length > available) throw new Error("inflate: invalid code");
    buffer >>>= length;
    available -= length;
    return found >> 4;
  };
  const readCodes = (): [Code, Code] => {
    const literals = readBits(5) + 257;
    const distances = readBits(5) + 1;
    const listed = readBits(4) + 4;
    const codeLengths = new Uint8Array(19);
    for (let i = 0; i < listed; i++) codeLengths[CODE_LENGTH_ORDER[i]] = readBits(3);
    const code = buildCode(codeLengths);
    const lengths = new Uint8Array(literals + distances);
    for (let i = 0; i < lengths.length; ) {
      const symbol = readSymbol(code);
      if (symbol < 16) {
        lengths[i++] = symbol;
        continue;
      }
      if (symbol === 16 && i === 0) throw new Error("inflate: nothing to repeat");
      const value = symbol === 16 ? lengths[i - 1] : 0;
      const times = symbol === 16 ? 3 + readBits(2) : symbol === 17 ? 3 + readBits(3) : 11 + readBits(7);
      if (i + times > lengths.length) throw new Error("inflate: too many code lengths");
      lengths.fill(value, i, i + times);
      i += times;
    }
    return [buildCode(lengths.subarray(0, literals)), buildCode(lengths.subarray(literals))];
  };

  for (let isLast = false; !isLast; ) {
    isLast = readBits(1) === 1;
    const type = readBits(2);
    if (type === 3) throw new Error("inflate: invalid block type");
    if (type === 0) {
      // Stored: begins at the next byte. Whole bytes read ahead go back.
      position -= available >> 3;
      buffer = 0;
      available = 0;
      if (position + 4 > data.length) throw new Error("inflate: unexpected end");
      const length = data[position] | (data[position + 1] << 8);
      const check = data[position + 2] | (data[position + 3] << 8);
      position += 4;
      if ((length ^ check) !== 0xffff || position + length > data.length) throw new Error("inflate: invalid stored block");
      reserve(length);
      out.set(data.subarray(position, position + length), size);
      position += length;
      size += length;
      continue;
    }
    const [literalCode, distanceCode] = type === 1 ? getFixedCodes() : readCodes();
    for (;;) {
      const symbol = readSymbol(literalCode);
      if (symbol === 256) break;
      if (symbol < 256) {
        reserve(1);
        out[size++] = symbol;
        continue;
      }
      if (symbol > 285) throw new Error("inflate: invalid length");
      const length = LENGTH_BASE[symbol - 257] + readBits(LENGTH_EXTRA[symbol - 257]);
      const distanceSymbol = readSymbol(distanceCode);
      if (distanceSymbol > 29) throw new Error("inflate: invalid distance");
      const distance = DISTANCE_BASE[distanceSymbol] + readBits(DISTANCE_EXTRA[distanceSymbol]);
      if (distance > size) throw new Error("inflate: distance too far back");
      reserve(length);
      // Byte by byte: the source may overlap what is being written.
      for (let i = 0; i < length; i++, size++) out[size] = out[size - distance];
    }
  }
  return out.subarray(0, size);
}
