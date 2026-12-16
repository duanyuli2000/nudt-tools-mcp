import test from 'node:test';
import assert from 'node:assert/strict';
import { createECDH } from 'node:crypto';
import { sm2Encrypt, sm3 } from '../src/sm2.js';

const hex = (bytes) => Array.from(bytes, (value) => value.toString(16).padStart(2, '0')).join('');
const bytes = (value) => Uint8Array.from(value.match(/../g), (pair) => parseInt(pair, 16));
const concat = (...parts) => Uint8Array.from(parts.flatMap((part) => Array.from(part)));
const u32 = (value) => Uint8Array.from([(value >>> 24) & 0xff, (value >>> 16) & 0xff, (value >>> 8) & 0xff, value & 0xff]);

const GX = '32c4ae2c1f1981195f9904466a39c9948fe30bbff2660be1715a4589334c74c7';
const GY = 'bc3736a2f4f6779c59bdcee36b692153d0a9877cc62a474002df32e52139f0a0';
const G = `04${GX}${GY}`;

test('SM3 matches the standard published test vectors', () => {
  assert.equal(hex(sm3(new TextEncoder().encode('abc'))),
    '66c7f0f462eeedd9d1f2d46bdc10e4e24167c4875cf2f7a2297da02b8f4ba8e0');
  assert.equal(hex(sm3(new TextEncoder().encode('abcd'.repeat(16)))),
    'debe9ff92275b8a138604889c18e5a4d6fdb70e5387e5765293dcba39c0c5732');
});

// Independent reference: derive kG with OpenSSL's SM2 ECDH, then build the
// C1C3C2 envelope from SM3 alone (no code from src/sm2.js except sm3).
function referenceEncrypt(text, scalarHex) {
  const message = new TextEncoder().encode(text);
  const ecdh = createECDH('SM2');
  ecdh.setPrivateKey(bytes(scalarHex));
  const point = bytes(ecdh.getPublicKey('hex').slice(2));
  const mask = sm3(concat(point, u32(1)));
  const c2 = Uint8Array.from(message, (value, index) => value ^ mask[index]);
  const c3 = sm3(concat(point.subarray(0, 32), message, point.subarray(32)));
  return hex(concat(point, c3, c2));
}

test('SM2 encryption produces the C1C3C2 layout used by Coremail', () => {
  assert.equal(sm2Encrypt('correct horse', G, { randomScalar: 1n }),
    referenceEncrypt('correct horse', '01'.padStart(64, '0')));
  assert.equal(sm2Encrypt('校园邮箱', G, { randomScalar: 2n }),
    referenceEncrypt('校园邮箱', '02'.padStart(64, '0')));
});

test('SM2 encryption rejects malformed keys and empty input', () => {
  assert.throws(() => sm2Encrypt('pw', '04deadbeef'), /SM2 公钥格式不正确/);
  assert.throws(() => sm2Encrypt('', G, { randomScalar: 1n }), /不能为空/);
  const ciphertext = sm2Encrypt('pw', G, { randomScalar: 3n });
  assert.match(ciphertext, /^[0-9a-f]+$/);
  assert.equal(ciphertext.length, 128 + 64 + 4);
});
