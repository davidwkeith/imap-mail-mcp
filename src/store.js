// A small JSON store for OAuth clients, hashed tokens and the passkey.
// The file has mode 0600. Tokens are stored only as SHA-256 hashes.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export const sha256 = (value) => crypto.createHash('sha256').update(value).digest('hex');
export const randomToken = (bytes = 32) => crypto.randomBytes(bytes).toString('base64url');

const EMPTY = () => ({
  clients: {},
  codes: {},
  accessTokens: {},
  refreshTokens: {},
  passkeys: [],
  setupCode: null,
  sentMessageIds: [],
  sendLog: [],
});

export class Store {
  constructor(dataDir) {
    this.file = path.join(dataDir, 'state.json');
    fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    this.data = fs.existsSync(this.file)
      ? { ...EMPTY(), ...JSON.parse(fs.readFileSync(this.file, 'utf8')) }
      : EMPTY();
  }

  save() {
    this.prune();
    const tmp = `${this.file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, this.file);
  }

  prune(now = Date.now()) {
    for (const key of ['codes', 'accessTokens', 'refreshTokens']) {
      for (const [hash, entry] of Object.entries(this.data[key])) {
        if (entry.expiresAt < now) delete this.data[key][hash];
      }
    }
    const dayAgo = now - 24 * 60 * 60 * 1000;
    this.data.sendLog = this.data.sendLog.filter((t) => t > dayAgo);
    this.data.sentMessageIds = this.data.sentMessageIds.slice(-500);
  }
}
