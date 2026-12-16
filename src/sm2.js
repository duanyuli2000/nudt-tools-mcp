import { randomBytes } from 'node:crypto';

// SM2 (GM/T 0003) curve parameters, matching the school's Coremail web client.
const P = BigInt('0xfffffffeffffffffffffffffffffffffffffffff00000000ffffffffffffffff');
const A = BigInt('0xfffffffeffffffffffffffffffffffffffffffff00000000fffffffffffffffc');
const B = BigInt('0x28e9fa9e9d9f5e344d5a9e4bcf6509a7f39789f515ab8f92ddbcbd414d940e93');
const N = BigInt('0xfffffffeffffffffffffffffffffffff7203df6b21c6052b53bbf40939d54123');
const G = {
  x: BigInt('0x32c4ae2c1f1981195f9904466a39c9948fe30bbff2660be1715a4589334c74c7'),
  y: BigInt('0xbc3736a2f4f6779c59bdcee36b692153d0a9877cc62a474002df32e52139f0a0'),
};

const SM3_IV = [
  0x7380166f, 0x4914b2b9, 0x172442d7, 0xda8a0600,
  0xa96f30bc, 0x163138aa, 0xe38dee4d, 0xb0fb0e4e,
];

const mod = (value) => ((value % P) + P) % P;
const rotl = (value, bits) => ((value << bits) | (value >>> (32 - bits))) >>> 0;

function modPow(base, exponent, modulus) {
  let result = 1n;
  let current = base % modulus;
  let remaining = exponent;
  while (remaining > 0n) {
    if (remaining & 1n) result = (result * current) % modulus;
    current = (current * current) % modulus;
    remaining >>= 1n;
  }
  return result;
}

function pointAdd(first, second) {
  if (!first) return second;
  if (!second) return first;
  let lambda;
  if (first.x === second.x) {
    if (mod(first.y + second.y) === 0n) return null;
    lambda = mod((3n * first.x * first.x + A) * modPow(2n * first.y, P - 2n, P));
  } else {
    lambda = mod((second.y - first.y) * modPow(second.x - first.x, P - 2n, P));
  }
  const x = mod(lambda * lambda - first.x - second.x);
  return { x, y: mod(lambda * (first.x - x) - first.y) };
}

function pointMultiply(scalar, point) {
  let result = null;
  let current = point;
  let remaining = scalar;
  while (remaining > 0n) {
    if (remaining & 1n) result = pointAdd(result, current);
    current = pointAdd(current, current);
    remaining >>= 1n;
  }
  return result;
}

function word(bytes, offset) {
  return ((bytes[offset] << 24) | (bytes[offset + 1] << 16) | (bytes[offset + 2] << 8) | bytes[offset + 3]) >>> 0;
}

function sm3Compress(state, block) {
  const w = [];
  for (let j = 0; j < 16; j += 1) w.push(word(block, j * 4));
  for (let j = 16; j < 68; j += 1) {
    const p1 = (x) => (x ^ rotl(x, 15) ^ rotl(x, 23)) >>> 0;
    w.push((p1((w[j - 16] ^ w[j - 9] ^ rotl(w[j - 3], 15)) >>> 0)
      ^ rotl(w[j - 13], 7) ^ w[j - 6]) >>> 0);
  }
  const wPrime = w.slice(0, 64).map((value, j) => (value ^ w[j + 4]) >>> 0);
  let [a, b, c, d, e, f, g, h] = state;
  for (let j = 0; j < 64; j += 1) {
    const t = j < 16 ? 0x79cc4519 : 0x7a879d8a;
    const a12 = rotl(a, 12);
    const ss1 = rotl((a12 + e + rotl(t, j % 32)) >>> 0, 7);
    const ss2 = (ss1 ^ a12) >>> 0;
    const ff = j < 16 ? (a ^ b ^ c) >>> 0 : ((a & b) | (a & c) | (b & c)) >>> 0;
    const gg = j < 16 ? (e ^ f ^ g) >>> 0 : ((e & f) | (~e & g)) >>> 0;
    const tt1 = (ff + d + ss2 + wPrime[j]) >>> 0;
    const tt2 = (gg + h + ss1 + w[j]) >>> 0;
    const p0 = (x) => (x ^ rotl(x, 9) ^ rotl(x, 17)) >>> 0;
    d = c;
    c = rotl(b, 9);
    b = a;
    a = tt1;
    h = g;
    g = rotl(f, 19);
    f = e;
    e = p0(tt2);
  }
  return state.map((value, index) => (value ^ [a, b, c, d, e, f, g, h][index]) >>> 0);
}

/** SM3 cryptographic hash (GM/T 0004), used by SM2's KDF and checksum. */
export function sm3(input) {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  const bitLength = BigInt(bytes.length) * 8n;
  const paddedLength = Math.ceil((bytes.length + 9) / 64) * 64;
  const padded = new Uint8Array(paddedLength);
  padded.set(bytes);
  padded[bytes.length] = 0x80;
  for (let i = 0; i < 8; i += 1) {
    padded[paddedLength - 1 - i] = Number((bitLength >> BigInt(8 * i)) & 0xffn);
  }
  let state = SM3_IV.slice();
  for (let offset = 0; offset < paddedLength; offset += 64) {
    state = sm3Compress(state, padded.subarray(offset, offset + 64));
  }
  return Uint8Array.from(state.flatMap((value) => [
    (value >>> 24) & 0xff, (value >>> 16) & 0xff, (value >>> 8) & 0xff, value & 0xff,
  ]));
}

const hex = (bytes) => Array.from(bytes, (value) => value.toString(16).padStart(2, '0')).join('');
const u32 = (value) => Uint8Array.from([
  (value >>> 24) & 0xff, (value >>> 16) & 0xff, (value >>> 8) & 0xff, value & 0xff,
]);
const concat = (...parts) => Uint8Array.from(parts.flatMap((part) => Array.from(part)));

function decodePoint(publicKeyHex) {
  if (typeof publicKeyHex !== 'string' || !/^04[0-9a-fA-F]{128}$/.test(publicKeyHex)) {
    throw new Error('邮箱服务器返回的 SM2 公钥格式不正确。');
  }
  const point = {
    x: BigInt(`0x${publicKeyHex.slice(2, 66)}`),
    y: BigInt(`0x${publicKeyHex.slice(66)}`),
  };
  if (point.x >= P || point.y >= P || mod(point.y * point.y) !== mod(point.x * point.x * point.x + A * point.x + B)) {
    throw new Error('邮箱服务器返回的 SM2 公钥无效。');
  }
  return point;
}

/**
 * SM2 public-key encryption in the C1C3C2 layout expected by Coremail's
 * `user:passKey` / `index.jsp` login handshake. Returns lowercase hex.
 */
export function sm2Encrypt(plaintext, publicKeyHex, options = {}) {
  const message = new TextEncoder().encode(String(plaintext));
  if (!message.length) throw new Error('待加密的密码不能为空。');
  const publicPoint = decodePoint(publicKeyHex);
  const scalar = options.randomScalar ?? (() => BigInt(`0x${randomBytes(32).toString('hex')}`) % (N - 1n) + 1n)();
  const c1Point = pointMultiply(scalar, G);
  const shared = pointMultiply(scalar, publicPoint);
  if (!c1Point || !shared) throw new Error('SM2 加密密钥协商失败。');
  const bigIntBytes = (value) => Uint8Array.from(
    value.toString(16).padStart(64, '0').match(/../g), (pair) => parseInt(pair, 16),
  );
  const x2 = bigIntBytes(shared.x);
  const y2 = bigIntBytes(shared.y);
  const z = concat(x2, y2);
  const mask = [];
  for (let counter = 1; mask.length < message.length; counter += 1) {
    mask.push(...sm3(concat(z, u32(counter))));
  }
  const c2 = Uint8Array.from(message, (value, index) => value ^ mask[index]);
  const c3 = sm3(concat(x2, message, y2));
  const c1 = bigIntBytes(c1Point.x);
  const c1y = bigIntBytes(c1Point.y);
  return hex(concat(c1, c1y, c3, c2));
}
