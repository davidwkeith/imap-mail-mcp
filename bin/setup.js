#!/usr/bin/env node
// Local setup on the Mac. Nothing here goes over the network except the IMAP sign-in check.
//   npm run setup               password, check, then passkey
//   npm run setup -- password   save the app-specific password in the Keychain
//   npm run setup -- check      sign in to iCloud IMAP once
//   npm run setup -- passkey    print a one-time code to add a passkey
//   npm run setup -- revoke     sign Claude out (delete all tokens)
import { spawnSync } from 'node:child_process';
import { loadConfig } from '../src/config.js';
import { Store } from '../src/store.js';
import { createSetupCode, SETUP_MS } from '../src/oauth.js';
import { Mail } from '../src/mail.js';

const config = loadConfig();
const step = process.argv[2] || 'all';

function savePassword() {
  console.log(`Paste the iCloud app-specific password for ${config.account}.`);
  console.log('Make one at https://account.apple.com under Sign-In and Security > App-Specific Passwords.');
  // "-w" as the last option makes security ask for the password, so it never shows in the shell history.
  const r = spawnSync('/usr/bin/security', ['add-generic-password', '-U', '-s', config.keychainService, '-a', config.account, '-w'], { stdio: 'inherit' });
  if (r.status !== 0) throw new Error('The Keychain did not save the password.');
  console.log('Saved in the login Keychain.');
}

async function check() {
  const mail = new Mail(config, { log: () => {} });
  const boxes = await mail.listMailboxes();
  console.log(`Signed in to iCloud Mail. ${boxes.length} mailboxes found.`);
}

function passkey() {
  const store = new Store(config.dataDir);
  const code = createSetupCode(store);
  console.log(`\nOpen ${new URL('/setup', config.publicUrl).href} on your Mac or iPhone.`);
  console.log(`Enter this code within ${SETUP_MS / 60000} minutes: ${code}`);
  console.log('The code works for one passkey. Run this step again to add another device.');
}

function revoke() {
  const store = new Store(config.dataDir);
  store.data.accessTokens = {};
  store.data.refreshTokens = {};
  store.data.codes = {};
  store.save();
  console.log('All Claude sessions are signed out. Restart the server: launchctl kickstart -k gui/$(id -u)/io.dwk.icloud-mail-mcp');
}

try {
  if (step === 'password' || step === 'all') savePassword();
  if (step === 'check' || step === 'all') await check();
  if (step === 'passkey' || step === 'all') passkey();
  if (step === 'revoke') revoke();
} catch (err) {
  console.error(err.message);
  process.exit(1);
}
