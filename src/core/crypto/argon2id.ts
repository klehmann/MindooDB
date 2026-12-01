/**
 * Argon2id (RFC 9106, version 0x13) and BLAKE2b (RFC 7693) in plain
 * TypeScript, with no platform dependency, so the same code hashes on every
 * runtime MindooDB supports (browser, React Native, Node, Workers).
 *
 * Used for the PIN of guest tickets (docs/accesscontrol.md §6.14): the
 * owner's client stores an Argon2id hash in the ticket and the sync server
 * verifies the PIN a guest sends. 64-bit words are kept as pairs of 32-bit
 * halves (low, high) in `Uint32Array`s; there is no BigInt on the hot path.
 *
 * Checked against the RFC 9106 test vector (§5.3) and the RFC 7693 BLAKE2b
 * vector in the unit tests.
 */

// ---------------------------------------------------------------------------
// BLAKE2b
// ---------------------------------------------------------------------------

const BLAKE2B_IV32 = new Uint32Array([
  0xf3bcc908, 0x6a09e667, 0x84caa73b, 0xbb67ae85, 0xfe94f82b, 0x3c6ef372, 0x5f1d36f1, 0xa54ff53a,
  0xade682d1, 0x510e527f, 0x2b3e6c1f, 0x9b05688c, 0xfb41bd6b, 0x1f83d9ab, 0x137e2179, 0x5be0cd19,
]);

const SIGMA8 = [
  0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15,
  14, 10, 4, 8, 9, 15, 13, 6, 1, 12, 0, 2, 11, 7, 5, 3,
  11, 8, 12, 0, 5, 2, 15, 13, 10, 14, 3, 6, 7, 1, 9, 4,
  7, 9, 3, 1, 13, 12, 11, 14, 2, 6, 5, 10, 4, 0, 15, 8,
  9, 0, 5, 7, 2, 4, 10, 15, 14, 1, 11, 12, 6, 8, 3, 13,
  2, 12, 6, 10, 0, 11, 8, 3, 4, 13, 7, 5, 15, 14, 1, 9,
  12, 5, 1, 15, 14, 13, 4, 10, 0, 7, 6, 3, 9, 2, 8, 11,
  13, 11, 7, 14, 12, 1, 3, 9, 5, 0, 15, 4, 8, 6, 2, 10,
  6, 15, 14, 9, 11, 3, 0, 8, 12, 2, 13, 7, 1, 4, 10, 5,
  10, 2, 8, 4, 7, 6, 1, 5, 15, 11, 9, 14, 3, 12, 13, 0,
  0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15,
  14, 10, 4, 8, 9, 15, 13, 6, 1, 12, 0, 2, 11, 7, 5, 3,
];
// Indices into the 32-bit view (two halves per 64-bit word).
const SIGMA82 = new Uint8Array(SIGMA8.map((x) => x * 2));

/** Add two 64-bit words stored as (lo, hi) at a and b in `v`; result at a. */
function add64aa(v: Uint32Array, a: number, b: number): void {
  const o0 = v[a] + v[b];
  let o1 = v[a + 1] + v[b + 1];
  if (o0 >= 0x100000000) o1++;
  v[a] = o0;
  v[a + 1] = o1;
}

/** Add a 64-bit constant (lo, hi) to the word at a. */
function add64ac(v: Uint32Array, a: number, b0: number, b1: number): void {
  let o0 = v[a] + b0;
  if (b0 < 0) o0 += 0x100000000;
  let o1 = v[a + 1] + b1;
  if (o0 >= 0x100000000) o1++;
  v[a] = o0;
  v[a + 1] = o1;
}

function blakeG(v: Uint32Array, m: Uint32Array, a: number, b: number, c: number, d: number, ix: number, iy: number): void {
  const x0 = m[ix];
  const x1 = m[ix + 1];
  const y0 = m[iy];
  const y1 = m[iy + 1];
  add64aa(v, a, b);
  add64ac(v, a, x0, x1);
  let xor0 = v[d] ^ v[a];
  let xor1 = v[d + 1] ^ v[a + 1];
  v[d] = xor1;
  v[d + 1] = xor0;
  add64aa(v, c, d);
  xor0 = v[b] ^ v[c];
  xor1 = v[b + 1] ^ v[c + 1];
  v[b] = (xor0 >>> 24) ^ (xor1 << 8);
  v[b + 1] = (xor1 >>> 24) ^ (xor0 << 8);
  add64aa(v, a, b);
  add64ac(v, a, y0, y1);
  xor0 = v[d] ^ v[a];
  xor1 = v[d + 1] ^ v[a + 1];
  v[d] = (xor0 >>> 16) ^ (xor1 << 16);
  v[d + 1] = (xor1 >>> 16) ^ (xor0 << 16);
  add64aa(v, c, d);
  xor0 = v[b] ^ v[c];
  xor1 = v[b + 1] ^ v[c + 1];
  v[b] = (xor1 >>> 31) ^ (xor0 << 1);
  v[b + 1] = (xor0 >>> 31) ^ (xor1 << 1);
}

interface Blake2bState {
  b: Uint8Array;
  h: Uint32Array;
  t: number;
  c: number;
  outlen: number;
}

function blake2bCompress(ctx: Blake2bState, last: boolean): void {
  const v = new Uint32Array(32);
  const m = new Uint32Array(32);
  for (let i = 0; i < 16; i++) {
    v[i] = ctx.h[i];
    v[i + 16] = BLAKE2B_IV32[i];
  }
  v[24] ^= ctx.t;
  v[25] ^= ctx.t / 0x100000000;
  if (last) {
    v[28] = ~v[28];
    v[29] = ~v[29];
  }
  for (let i = 0; i < 32; i++) {
    m[i] = ctx.b[4 * i] ^ (ctx.b[4 * i + 1] << 8) ^ (ctx.b[4 * i + 2] << 16) ^ (ctx.b[4 * i + 3] << 24);
  }
  for (let i = 0; i < 12; i++) {
    const s = i * 16;
    blakeG(v, m, 0, 8, 16, 24, SIGMA82[s + 0], SIGMA82[s + 1]);
    blakeG(v, m, 2, 10, 18, 26, SIGMA82[s + 2], SIGMA82[s + 3]);
    blakeG(v, m, 4, 12, 20, 28, SIGMA82[s + 4], SIGMA82[s + 5]);
    blakeG(v, m, 6, 14, 22, 30, SIGMA82[s + 6], SIGMA82[s + 7]);
    blakeG(v, m, 0, 10, 20, 30, SIGMA82[s + 8], SIGMA82[s + 9]);
    blakeG(v, m, 2, 12, 22, 24, SIGMA82[s + 10], SIGMA82[s + 11]);
    blakeG(v, m, 4, 14, 16, 26, SIGMA82[s + 12], SIGMA82[s + 13]);
    blakeG(v, m, 6, 8, 18, 28, SIGMA82[s + 14], SIGMA82[s + 15]);
  }
  for (let i = 0; i < 16; i++) {
    ctx.h[i] = ctx.h[i] ^ v[i] ^ v[i + 16];
  }
}

function blake2bInit(outlen: number, key?: Uint8Array): Blake2bState {
  if (outlen <= 0 || outlen > 64) throw new Error("blake2b: output length must be 1..64");
  if (key && key.length > 64) throw new Error("blake2b: key must be at most 64 bytes");
  const ctx: Blake2bState = { b: new Uint8Array(128), h: new Uint32Array(16), t: 0, c: 0, outlen };
  for (let i = 0; i < 16; i++) ctx.h[i] = BLAKE2B_IV32[i];
  const keylen = key ? key.length : 0;
  ctx.h[0] ^= 0x01010000 ^ (keylen << 8) ^ outlen;
  if (key && keylen > 0) {
    blake2bUpdate(ctx, key);
    ctx.c = 128;
  }
  return ctx;
}

function blake2bUpdate(ctx: Blake2bState, input: Uint8Array): void {
  for (let i = 0; i < input.length; i++) {
    if (ctx.c === 128) {
      ctx.t += ctx.c;
      blake2bCompress(ctx, false);
      ctx.c = 0;
    }
    ctx.b[ctx.c++] = input[i];
  }
}

function blake2bFinal(ctx: Blake2bState): Uint8Array {
  ctx.t += ctx.c;
  while (ctx.c < 128) ctx.b[ctx.c++] = 0;
  blake2bCompress(ctx, true);
  const out = new Uint8Array(ctx.outlen);
  for (let i = 0; i < ctx.outlen; i++) {
    out[i] = ctx.h[i >> 2] >> (8 * (i & 3));
  }
  return out;
}

/** BLAKE2b (RFC 7693) of the concatenated `inputs`, `outlen` bytes (1..64). */
export function blake2b(inputs: Uint8Array | Uint8Array[], outlen = 64, key?: Uint8Array): Uint8Array {
  const ctx = blake2bInit(outlen, key);
  for (const input of Array.isArray(inputs) ? inputs : [inputs]) blake2bUpdate(ctx, input);
  return blake2bFinal(ctx);
}

// ---------------------------------------------------------------------------
// Argon2id
// ---------------------------------------------------------------------------

const ARGON2_VERSION = 0x13;
const ARGON2_TYPE_ID = 2;
/** Words (32-bit) per 1 KiB block: 128 64-bit words. */
const BLOCK_WORDS = 256;

export interface Argon2idParams {
  /** Memory in KiB (at least 8 × parallelism). */
  memoryKiB: number;
  /** Passes over memory (at least 1). */
  iterations: number;
  /** Lanes (1..255 here). */
  parallelism: number;
  /** Tag length in bytes (at least 4). */
  hashLength: number;
}

function le32(n: number): Uint8Array {
  const out = new Uint8Array(4);
  out[0] = n & 0xff;
  out[1] = (n >>> 8) & 0xff;
  out[2] = (n >>> 16) & 0xff;
  out[3] = (n >>> 24) & 0xff;
  return out;
}

/** H' (RFC 9106 §3.3): variable-length hash built from BLAKE2b. */
function hPrime(outLength: number, input: Uint8Array[]): Uint8Array {
  const prefixed = [le32(outLength), ...input];
  if (outLength <= 64) return blake2b(prefixed, outLength);
  const out = new Uint8Array(outLength);
  const r = Math.ceil(outLength / 32) - 2;
  let v = blake2b(prefixed, 64);
  out.set(v.subarray(0, 32), 0);
  for (let i = 1; i < r; i++) {
    v = blake2b(v, 64);
    out.set(v.subarray(0, 32), i * 32);
  }
  v = blake2b(v, outLength - 32 * r);
  out.set(v, r * 32);
  return out;
}

/** Writes 2 * lo32(x) * lo32(y) as a 64-bit product into `tmp[0..1]`. */
function mul2(xl: number, yl: number, tmp: Uint32Array): void {
  const a0 = xl & 0xffff;
  const a1 = xl >>> 16;
  const b0 = yl & 0xffff;
  const b1 = yl >>> 16;
  const ll = a0 * b0;
  const lh = a0 * b1;
  const hl = a1 * b0;
  const hh = a1 * b1;
  const mid = (ll >>> 16) + (lh & 0xffff) + (hl & 0xffff);
  const lo = (((mid & 0xffff) << 16) | (ll & 0xffff)) >>> 0;
  const hi = (hh + (lh >>> 16) + (hl >>> 16) + (mid >>> 16)) >>> 0;
  tmp[0] = (lo << 1) >>> 0;
  tmp[1] = ((hi << 1) | (lo >>> 31)) >>> 0;
}

/** floor(a * b / 2^32) for 32-bit unsigned a, b, exact (the product can exceed 2^53). */
function mulHi(a: number, b: number): number {
  const a0 = a & 0xffff;
  const a1 = a >>> 16;
  const b0 = b & 0xffff;
  const b1 = b >>> 16;
  const ll = a0 * b0;
  const lh = a0 * b1;
  const hl = a1 * b0;
  const mid = (ll >>> 16) + (lh & 0xffff) + (hl & 0xffff);
  return a1 * b1 + (lh >>> 16) + (hl >>> 16) + Math.floor(mid / 0x10000);
}

/** a = a + b + 2 * lo(a) * lo(b), on 64-bit words at word offsets a, b of `v`. */
function fBlaMka(v: Uint32Array, a: number, b: number, tmp: Uint32Array): void {
  mul2(v[a], v[b], tmp);
  let lo = v[a] + v[b];
  let hi = v[a + 1] + v[b + 1] + (lo >= 0x100000000 ? 1 : 0);
  lo >>>= 0;
  const lo2 = lo + tmp[0];
  hi = hi + tmp[1] + (lo2 >= 0x100000000 ? 1 : 0);
  v[a] = lo2 >>> 0;
  v[a + 1] = hi >>> 0;
}

function rotr64(v: Uint32Array, d: number, n: number): void {
  const lo = v[d];
  const hi = v[d + 1];
  if (n === 32) {
    v[d] = hi;
    v[d + 1] = lo;
  } else if (n < 32) {
    v[d] = (lo >>> n) | (hi << (32 - n));
    v[d + 1] = (hi >>> n) | (lo << (32 - n));
  } else {
    const k = n - 32;
    v[d] = (hi >>> k) | (lo << (32 - k));
    v[d + 1] = (lo >>> k) | (hi << (32 - k));
  }
}

function xor64(v: Uint32Array, d: number, a: number): void {
  v[d] ^= v[a];
  v[d + 1] ^= v[a + 1];
}

function gb(v: Uint32Array, a: number, b: number, c: number, d: number, tmp: Uint32Array): void {
  fBlaMka(v, a, b, tmp);
  xor64(v, d, a);
  rotr64(v, d, 32);
  fBlaMka(v, c, d, tmp);
  xor64(v, b, c);
  rotr64(v, b, 24);
  fBlaMka(v, a, b, tmp);
  xor64(v, d, a);
  rotr64(v, d, 16);
  fBlaMka(v, c, d, tmp);
  xor64(v, b, c);
  rotr64(v, b, 63);
}

/** The permutation P on 16 64-bit words, given as their 32-bit offsets. */
function permute(v: Uint32Array, w: number[], tmp: Uint32Array): void {
  gb(v, w[0], w[4], w[8], w[12], tmp);
  gb(v, w[1], w[5], w[9], w[13], tmp);
  gb(v, w[2], w[6], w[10], w[14], tmp);
  gb(v, w[3], w[7], w[11], w[15], tmp);
  gb(v, w[0], w[5], w[10], w[15], tmp);
  gb(v, w[1], w[6], w[11], w[12], tmp);
  gb(v, w[2], w[7], w[8], w[13], tmp);
  gb(v, w[3], w[4], w[9], w[14], tmp);
}

const ROW_OFFSETS: number[][] = [];
const COLUMN_OFFSETS: number[][] = [];
for (let i = 0; i < 8; i++) {
  const row: number[] = [];
  const column: number[] = [];
  for (let j = 0; j < 16; j++) row.push((16 * i + j) * 2);
  for (let j = 0; j < 8; j++) {
    column.push((2 * i + 16 * j) * 2, (2 * i + 1 + 16 * j) * 2);
  }
  ROW_OFFSETS.push(row);
  COLUMN_OFFSETS.push(column);
}

/**
 * G(X, Y) of RFC 9106 §3.5, written to `out` (XOR-ed into it when `xorInto`):
 * R = X ^ Y; P on rows, then on columns; result Z ^ R.
 */
function compress(
  memory: Uint32Array,
  xOff: number,
  yOff: number,
  out: Uint32Array,
  outOff: number,
  xorInto: boolean,
  r: Uint32Array,
  z: Uint32Array,
  tmp: Uint32Array,
): void {
  for (let i = 0; i < BLOCK_WORDS; i++) r[i] = memory[xOff + i] ^ memory[yOff + i];
  z.set(r);
  for (let i = 0; i < 8; i++) permute(z, ROW_OFFSETS[i], tmp);
  for (let i = 0; i < 8; i++) permute(z, COLUMN_OFFSETS[i], tmp);
  if (xorInto) {
    for (let i = 0; i < BLOCK_WORDS; i++) out[outOff + i] ^= z[i] ^ r[i];
  } else {
    for (let i = 0; i < BLOCK_WORDS; i++) out[outOff + i] = z[i] ^ r[i];
  }
}

function blockToBytes(memory: Uint32Array, off: number): Uint8Array {
  const out = new Uint8Array(1024);
  for (let i = 0; i < BLOCK_WORDS; i++) {
    const w = memory[off + i];
    out[4 * i] = w & 0xff;
    out[4 * i + 1] = (w >>> 8) & 0xff;
    out[4 * i + 2] = (w >>> 16) & 0xff;
    out[4 * i + 3] = (w >>> 24) & 0xff;
  }
  return out;
}

function bytesToBlock(bytes: Uint8Array, memory: Uint32Array, off: number): void {
  for (let i = 0; i < BLOCK_WORDS; i++) {
    memory[off + i] = (bytes[4 * i] | (bytes[4 * i + 1] << 8) | (bytes[4 * i + 2] << 16) | (bytes[4 * i + 3] << 24)) >>> 0;
  }
}

/**
 * Argon2id tag of `password` with `salt` (RFC 9106). `secret` and
 * `associatedData` are optional (the RFC test vector uses both).
 */
export function argon2id(
  password: Uint8Array,
  salt: Uint8Array,
  params: Argon2idParams,
  options?: { secret?: Uint8Array; associatedData?: Uint8Array },
): Uint8Array {
  const { memoryKiB, iterations, parallelism, hashLength } = params;
  if (!Number.isInteger(parallelism) || parallelism < 1 || parallelism > 255) throw new Error("argon2id: parallelism must be 1..255");
  if (!Number.isInteger(iterations) || iterations < 1) throw new Error("argon2id: iterations must be at least 1");
  if (!Number.isInteger(memoryKiB) || memoryKiB < 8 * parallelism) throw new Error("argon2id: memory must be at least 8 KiB per lane");
  if (!Number.isInteger(hashLength) || hashLength < 4) throw new Error("argon2id: hash length must be at least 4");
  if (salt.length < 8) throw new Error("argon2id: salt must be at least 8 bytes");
  const secret = options?.secret ?? new Uint8Array(0);
  const ad = options?.associatedData ?? new Uint8Array(0);

  const h0 = blake2b(
    [
      le32(parallelism),
      le32(hashLength),
      le32(memoryKiB),
      le32(iterations),
      le32(ARGON2_VERSION),
      le32(ARGON2_TYPE_ID),
      le32(password.length),
      password,
      le32(salt.length),
      salt,
      le32(secret.length),
      secret,
      le32(ad.length),
      ad,
    ],
    64,
  );

  const segmentLength = Math.floor(memoryKiB / (4 * parallelism));
  const laneLength = segmentLength * 4;
  const blockCount = laneLength * parallelism;
  const memory = new Uint32Array(blockCount * BLOCK_WORDS);
  const blockOff = (lane: number, index: number) => (lane * laneLength + index) * BLOCK_WORDS;

  for (let lane = 0; lane < parallelism; lane++) {
    bytesToBlock(hPrime(1024, [h0, le32(0), le32(lane)]), memory, blockOff(lane, 0));
    bytesToBlock(hPrime(1024, [h0, le32(1), le32(lane)]), memory, blockOff(lane, 1));
  }

  const r = new Uint32Array(BLOCK_WORDS);
  const z = new Uint32Array(BLOCK_WORDS);
  const tmp = new Uint32Array(2);
  // Argon2i addressing (pass 0, slices 0 and 1): input and address blocks.
  const addressScratch = new Uint32Array(BLOCK_WORDS * 3);
  const ZERO = 0;
  const INPUT = BLOCK_WORDS;
  const ADDRESS = BLOCK_WORDS * 2;

  const nextAddresses = () => {
    // input counter (word 6) += 1
    addressScratch[INPUT + 12] = (addressScratch[INPUT + 12] + 1) >>> 0;
    // address = G(0, G(0, input))
    compress(addressScratch, ZERO, INPUT, addressScratch, ADDRESS, false, r, z, tmp);
    compress(addressScratch, ZERO, ADDRESS, addressScratch, ADDRESS, false, r, z, tmp);
  };

  for (let pass = 0; pass < iterations; pass++) {
    for (let slice = 0; slice < 4; slice++) {
      for (let lane = 0; lane < parallelism; lane++) {
        const dataIndependent = pass === 0 && slice < 2;
        if (dataIndependent) {
          addressScratch.fill(0);
          addressScratch[INPUT + 0] = pass;
          addressScratch[INPUT + 2] = lane;
          addressScratch[INPUT + 4] = slice;
          addressScratch[INPUT + 6] = blockCount;
          addressScratch[INPUT + 8] = iterations;
          addressScratch[INPUT + 10] = ARGON2_TYPE_ID;
        }
        let startIndex = 0;
        if (pass === 0 && slice === 0) {
          startIndex = 2;
          if (dataIndependent) nextAddresses();
        }
        for (let index = startIndex; index < segmentLength; index++) {
          const current = slice * segmentLength + index;
          const prev = current === 0 ? laneLength - 1 : current - 1;
          let j1: number;
          let j2: number;
          if (dataIndependent) {
            if (index % 128 === 0) nextAddresses();
            const word = (index % 128) * 2;
            j1 = addressScratch[ADDRESS + word];
            j2 = addressScratch[ADDRESS + word + 1];
          } else {
            const prevOff = blockOff(lane, prev);
            j1 = memory[prevOff];
            j2 = memory[prevOff + 1];
          }
          const refLane = pass === 0 && slice === 0 ? lane : j2 % parallelism;
          const sameLane = refLane === lane;
          let referenceAreaSize: number;
          if (pass === 0) {
            if (slice === 0) referenceAreaSize = index - 1;
            else if (sameLane) referenceAreaSize = slice * segmentLength + index - 1;
            else referenceAreaSize = slice * segmentLength + (index === 0 ? -1 : 0);
          } else if (sameLane) {
            referenceAreaSize = laneLength - segmentLength + index - 1;
          } else {
            referenceAreaSize = laneLength - segmentLength + (index === 0 ? -1 : 0);
          }
          // relative position: J1^2 / 2^32, then scaled into the area.
          const x = mulHi(j1, j1);
          const y = mulHi(referenceAreaSize, x);
          const relative = referenceAreaSize - 1 - y;
          const start = pass === 0 || slice === 3 ? 0 : (slice + 1) * segmentLength;
          const refIndex = (start + relative) % laneLength;
          compress(
            memory,
            blockOff(lane, prev),
            blockOff(refLane, refIndex),
            memory,
            blockOff(lane, current),
            pass > 0,
            r,
            z,
            tmp,
          );
        }
      }
    }
  }

  const finalBlock = new Uint32Array(BLOCK_WORDS);
  for (let lane = 0; lane < parallelism; lane++) {
    const off = blockOff(lane, laneLength - 1);
    for (let i = 0; i < BLOCK_WORDS; i++) finalBlock[i] ^= memory[off + i];
  }
  return hPrime(hashLength, [blockToBytes(finalBlock, 0)]);
}
