// Checks the seal-password verifier: a correct password verifies, a wrong one
// does not, and every guard carries a fresh random salt.
//
//   npm run seal:guard
import assert from 'node:assert/strict';
import { hashPassword, verifyPassword, loadGuard } from '../scripts/seal-guard-lib.mjs';

const PW = 'correct horse battery staple';
const guard = hashPassword(PW);

assert.equal(guard.v, 1, 'guard version');
assert.ok(verifyPassword(PW, guard), 'the right password verifies');
assert.ok(!verifyPassword('wrong password entirely', guard), 'a wrong password is rejected');
assert.ok(!verifyPassword('', guard), 'an empty password is rejected');
assert.ok(!verifyPassword(PW + ' ', guard), 'a near-miss is rejected');

const guard2 = hashPassword(PW);
assert.notEqual(guard.salt, guard2.salt, 'salt is random per call');
assert.notEqual(guard.hash, guard2.hash, 'the hash differs when the salt differs');
assert.ok(verifyPassword(PW, guard2), 'the second guard also verifies the same password');

assert.equal(loadGuard('/no/such/dir/at/all'), null, 'a folder with no guard loads as null');

console.log('seal-guard: all checks passed');
