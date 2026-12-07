// =============================================================================
// seal-guard-lib.mjs — the seal-password verifier.
//
// Shared by two scripts:
//   • make-seal-guard.mjs  SETS the password, on the source checkout.
//   • seal.mjs             CHECKS it, on the machine being sealed.
//
// Dependency-free (only node:crypto), so it travels inside a run-only
// deployment beside seal.mjs with no node_modules.
//
// WHAT IS AND IS NOT STORED
// The password itself is NEVER written anywhere. What is stored, in
// seal-guard.json, is a salted scrypt hash of it — enough to answer "was that
// the password?" and nothing more. A hash cannot be turned back into the
// password, so the password cannot be recovered from a machine: it exists only
// in the installer's head and only while they are sealing a machine.
//
// WHAT THE PASSWORD GUARDS, AND WHAT IT DOES NOT
// The password authorises the act of SEALING (binding a deployment to a
// machine). It is deliberately NOT an input to the runtime decryption — that
// stays the machine's DPAPI-wrapped key alone — so a sealed connector still
// starts by itself at boot with nobody logged in. Because the password is not
// used at runtime, it does not stop an administrator on an already-sealed PC
// from reading the decrypted code through DPAPI (nothing can, while the thing
// must start unattended). What it stops is someone taking a copied deployment
// and RE-SEALING it onto a machine of their own: that now needs the password.
//
// Note: seal-guard.json ships inside every deployment, so a weak password can
// be attacked offline. scrypt with a high cost and a long password is the
// defence. Use 16+ characters.
// =============================================================================
import { randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

/** scrypt cost. N*r*128 ≈ 32 MB of memory per guess, so maxmem must exceed it. */
export const PARAMS = { N: 32768, r: 8, p: 1, keylen: 32 };
export const MAXMEM = 64 * 1024 * 1024;
export const GUARD_FILE = 'seal-guard.json';

export function guardPath(dir) {
  return join(dir, GUARD_FILE);
}

/** The guard for a folder, or null if it carries none. Throws if it is corrupt. */
export function loadGuard(dir) {
  const p = guardPath(dir);
  if (!existsSync(p)) return null;
  let g;
  try {
    g = JSON.parse(readFileSync(p, 'utf8'));
  } catch {
    throw new Error(`${GUARD_FILE} is present but is not valid JSON`);
  }
  if (!g || g.v !== 1 || typeof g.salt !== 'string' || typeof g.hash !== 'string' || !g.params) {
    throw new Error(`${GUARD_FILE} is present but malformed`);
  }
  return g;
}

/** Make a guard record from a password. The password is not kept. */
export function hashPassword(password) {
  if (typeof password !== 'string' || password.length === 0) {
    throw new Error('password must be a non-empty string');
  }
  const salt = randomBytes(16);
  const { N, r, p, keylen } = PARAMS;
  const hash = scryptSync(password, salt, keylen, { N, r, p, maxmem: MAXMEM });
  return {
    v: 1,
    salt: salt.toString('hex'),
    hash: hash.toString('hex'),
    params: { N, r, p, keylen },
    createdAt: new Date().toISOString(),
  };
}

/** Constant-time check of a password against a guard. */
export function verifyPassword(password, guard) {
  if (typeof password !== 'string' || password.length === 0) return false;
  const { N, r, p, keylen } = guard.params;
  const derived = scryptSync(password, Buffer.from(guard.salt, 'hex'), keylen, { N, r, p, maxmem: MAXMEM });
  const expected = Buffer.from(guard.hash, 'hex');
  if (derived.length !== expected.length) return false;
  return timingSafeEqual(derived, expected);
}

/** A password from `--password=…`, `--password …`, or $SEAL_PASSWORD; else null. */
export function readPasswordFromArgsEnv(argv = process.argv.slice(2)) {
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--password=')) return a.slice('--password='.length);
    if (a === '--password') return argv[i + 1] ?? null;
  }
  if (process.env.SEAL_PASSWORD) return process.env.SEAL_PASSWORD;
  return null;
}
