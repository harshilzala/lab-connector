// =============================================================================
// make-seal-guard.mjs — set (or rotate) the product's seal password.
//
//   npm run seal:password                      prompt, hidden, twice
//   npm run seal:password -- --password=SECRET  non-interactive (CI)
//   SEAL_PASSWORD=SECRET npm run seal:password
//
// Writes scripts/seal-guard.json — a SALTED SCRYPT HASH of the password, never
// the password itself. Commit that file. `npm run dist` copies it into every
// deployment, and seal.mjs then refuses to seal a machine unless the same
// password is supplied.
//
// The password is used only when sealing a machine. It is NOT needed to run the
// connector, so unattended restart is unaffected. See seal-guard-lib.mjs for
// what this does and does not protect.
// =============================================================================
import { writeFileSync, existsSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { PARAMS, guardPath, hashPassword, readPasswordFromArgsEnv } from './seal-guard-lib.mjs';

const HERE = import.meta.dirname;

/** Read a line from the terminal without echoing it. Needs a real TTY. */
function promptHidden(question) {
  return new Promise((resolve, reject) => {
    const { stdin, stdout } = process;
    if (!stdin.isTTY) {
      reject(new Error('not a terminal — pass --password=… or set SEAL_PASSWORD'));
      return;
    }
    stdout.write(question);
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding('utf8');
    let buf = '';
    const finish = (value) => {
      stdin.removeListener('data', onData);
      stdin.setRawMode(false);
      stdin.pause();
      stdout.write('\n');
      resolve(value);
    };
    const onData = (data) => {
      for (const ch of data) {
        if (ch === '\r' || ch === '\n' || ch === '\u0004') return finish(buf);
        if (ch === '\u0003') {
          // Ctrl-C
          stdin.setRawMode(false);
          stdin.pause();
          stdout.write('\n');
          process.exit(130);
        }
        if (ch === '\u007f' || ch === '\b') buf = buf.slice(0, -1);
        else buf += ch;
      }
    };
    stdin.on('data', onData);
  });
}

async function main() {
  let password = readPasswordFromArgsEnv();
  if (password == null) {
    password = await promptHidden('Set seal password: ');
    const again = await promptHidden('Confirm seal password: ');
    if (password !== again) {
      console.error('\n  passwords did not match — nothing written.\n');
      process.exit(1);
    }
  }
  if (!password) {
    console.error('  empty password — nothing written.');
    process.exit(1);
  }
  if (password.length < 16) {
    console.warn('\n  WARNING: short password. The verifier ships inside every deployment and');
    console.warn('  can be attacked offline, so a short password is weak. Use 16+ characters.');
  }

  const guard = hashPassword(password);
  const p = guardPath(HERE);
  const existed = existsSync(p);
  writeFileSync(p, JSON.stringify(guard, null, 2) + '\n', 'utf8');

  console.log(`\n  ${existed ? 'rotated the seal password →' : 'wrote'} ${p}`);
  console.log(`  scrypt N=${PARAMS.N} r=${PARAMS.r} p=${PARAMS.p}; the password itself is NOT stored.`);
  console.log('\n  Next:');
  console.log('    1. commit seal-guard.json');
  console.log('    2. rebuild deployments (npm run dist) so they carry it');
  console.log('    3. re-seal each machine with this password (node seal.mjs)\n');
  if (existed) {
    console.log('  A rotated password does NOT unseal machines already sealed with the old one;');
    console.log('  they keep running. It only governs the next seal of each machine.\n');
  }
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error('  ' + (err?.message ?? err));
    process.exit(1);
  });
}
