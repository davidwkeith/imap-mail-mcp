// Config and password-file checks. No mail server needed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadConfig } from '../src/config.js';
import { readPasswordFile } from '../src/secret.js';

test('MAIL_USER and PUBLIC_URL are required outside test mode', () => {
  assert.throws(() => loadConfig({ PUBLIC_URL: 'https://mail.example.com' }), /MAIL_USER/);
  assert.throws(() => loadConfig({ MAIL_USER: 'a@example.com' }), /PUBLIC_URL/);
});

test('MAIL_FROM defaults to MAIL_USER, and the ICLOUD_ names still work', () => {
  const a = loadConfig({ MAIL_USER: 'a@example.com', PUBLIC_URL: 'https://mail.example.com' });
  assert.equal(a.from, 'a@example.com');
  const b = loadConfig({ ICLOUD_USER: 'b@icloud.com', ICLOUD_FROM: 'me@example.com', PUBLIC_URL: 'https://mail.example.com' });
  assert.equal(b.account, 'b@icloud.com');
  assert.equal(b.from, 'me@example.com');
  assert.equal(b.imap.host, 'imap.mail.me.com');
  assert.equal(b.smtp.secure, false);
});

test('the password file must be readable only by you', { skip: process.platform === 'win32' }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mail-pw-'));
  const file = path.join(dir, 'password');
  fs.writeFileSync(file, 'app-password\n', { mode: 0o644 });
  fs.chmodSync(file, 0o644);
  await assert.rejects(readPasswordFile(file), /chmod 600/);
  fs.chmodSync(file, 0o600);
  assert.equal(await readPasswordFile(file), 'app-password');
  await assert.rejects(readPasswordFile(path.join(dir, 'missing')), /Cannot read/);
});
