#!/usr/bin/env node
// Local setup on the server. Nothing here goes over the network except the IMAP sign-in check.
//   npm run setup               password, check, then passkey
//   npm run setup -- password   save the app password in the macOS Keychain
//   npm run setup -- check      sign in to IMAP once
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
  if (config.passwordFile || process.platform !== 'darwin') {
    console.log('The password comes from MAIL_PASSWORD_FILE. Put the app password in that file, then run: chmod 600 <file>');
    if (!config.passwordFile) throw new Error('Set MAIL_PASSWORD_FILE. The Keychain is only on macOS.');
    return;
  }
  console.log(`Paste the app password for ${config.account}.`);
  // "-w" as the last option makes security ask for the password, so it never shows in the shell history.
  const r = spawnSync('/usr/bin/security', ['add-generic-password', '-U', '-s', config.keychainService, '-a', config.account, '-w'], { stdio: 'inherit' });
  if (r.status !== 0) throw new Error('The Keychain did not save the password.');
  console.log('Saved in the login Keychain.');
}

async function check() {
  const mail = new Mail(config, { log: () => {} });
  const boxes = await mail.listMailboxes();
  console.log(`Signed in to ${config.imap.host}. ${boxes.length} mailboxes found.`);
}

function passkey() {
  const store = new Store(config.dataDir);
  const code = createSetupCode(store);
  console.log(`\nOpen ${new URL('/setup', config.publicUrl).href} on the phone or computer that will hold your passkey.`);
  console.log(`Enter this code within ${SETUP_MS / 60000} minutes: ${code}`);
  console.log('The code works for one passkey. Run this step again to add another device.');
}

function revoke() {
  const store = new Store(config.dataDir);
  store.data.accessTokens = {};
  store.data.refreshTokens = {};
  store.data.codes = {};
  store.save();
  console.log('All Claude sessions are signed out. Restart the server.');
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
