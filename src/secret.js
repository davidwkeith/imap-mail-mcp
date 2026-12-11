// Reads the mail app password. On macOS it comes from the login Keychain.
// With MAIL_PASSWORD_FILE set, it comes from that file, on any system.
// The password never goes into a log or a tool result.
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';

export async function readAppPassword(config) {
  if (config.testMode) {
    // Test mode only, for the local test mail server.
    return process.env.MAIL_PASSWORD || process.env.ICLOUD_APP_PASSWORD || 'test';
  }
  if (config.passwordFile) return readPasswordFile(config.passwordFile);
  if (process.platform !== 'darwin') {
    throw new Error('Set MAIL_PASSWORD_FILE. The Keychain is only on macOS.');
  }
  return new Promise((resolve, reject) => {
    execFile(
      '/usr/bin/security',
      ['find-generic-password', '-s', config.keychainService, '-a', config.account, '-w'],
      { timeout: 10_000 },
      (err, stdout) => {
        if (err) {
          reject(new Error('Cannot read the app password from the Keychain. Run "npm run setup -- password".'));
          return;
        }
        resolve(stdout.replace(/\n$/, ''));
      },
    );
  });
}

export async function readPasswordFile(file) {
  let stat;
  try {
    stat = await fs.stat(file);
  } catch {
    throw new Error('Cannot read MAIL_PASSWORD_FILE.');
  }
  // Refuse a file that other users can read. Windows has no such mode bits.
  if (process.platform !== 'win32' && (stat.mode & 0o077)) {
    throw new Error('Only you can read MAIL_PASSWORD_FILE. Run: chmod 600 <file>');
  }
  const value = (await fs.readFile(file, 'utf8')).replace(/\r?\n$/, '');
  if (!value) throw new Error('MAIL_PASSWORD_FILE is empty.');
  return value;
}
