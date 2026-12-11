// Reads the iCloud app-specific password from the macOS Keychain.
// The password never goes into a file, a log or a tool result.
import { execFile } from 'node:child_process';

export function readAppPassword(config) {
  if (config.testMode) {
    // Test mode only, for the local test mail server. Never set this on the Mac.
    return Promise.resolve(process.env.ICLOUD_APP_PASSWORD || 'test');
  }
  return new Promise((resolve, reject) => {
    execFile(
      '/usr/bin/security',
      ['find-generic-password', '-s', config.keychainService, '-a', config.account, '-w'],
      { timeout: 10_000 },
      (err, stdout) => {
        if (err) {
          reject(new Error('Cannot read the app-specific password from the Keychain. Run "npm run setup".'));
          return;
        }
        resolve(stdout.replace(/\n$/, ''));
      },
    );
  });
}
