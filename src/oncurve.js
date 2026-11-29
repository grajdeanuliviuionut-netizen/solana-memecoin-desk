'use strict';
/**
 * ed25519 on-curve check for Solana addresses.
 * Used only to tell a normal wallet (on-curve) from a PDA (off-curve):
 * pools, curves and lockers. No keys are generated, stored, signed or sent.
 */
const { ed25519 } = require('@noble/curves/ed25519');

const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';

function decodeBase58(str) {
  if (typeof str !== 'string' || !str) return null;
  const acc = [];
  for (const ch of str) {
    let n = B58.indexOf(ch);
    if (n < 0) return null;
    for (let i = 0; i < acc.length; i++) {
      n += acc[i] * 58;
      acc[i] = n & 0xff;
      n >>= 8;
    }
    while (n > 0) {
      acc.push(n & 0xff);
      n >>= 8;
    }
  }
  for (const ch of str) {
    if (ch !== '1') break;
    acc.push(0);
  }
  const out = new Uint8Array(acc.length);
  for (let i = 0; i < acc.length; i++) out[out.length - 1 - i] = acc[i];
  return out;
}

/** true = on-curve (ordinary wallet); false = off-curve (PDA) or invalid. */
function isOnCurve(address) {
  const bytes = decodeBase58(address);
  if (!bytes || bytes.length !== 32) return false;
  try {
    ed25519.Point.fromBytes(bytes);
    return true;
  } catch {
    return false;
  }
}

module.exports = { isOnCurve, decodeBase58 };
