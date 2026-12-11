// Passkey setup and consent, with a software authenticator in place of Touch ID.
// No mail server is needed for this test.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { isoCBOR } from '@simplewebauthn/server/helpers';
import { loadConfig } from '../src/config.js';
import { createApp } from '../src/server.js';
import { createSetupCode } from '../src/oauth.js';
import { Store } from '../src/store.js';

const PORT = 18788;
const ORIGIN = `http://localhost:${PORT}`;
const REDIRECT = 'https://claude.ai/api/mcp/auth_callback';
let server, ctx, dataDir;

const b64u = (b) => Buffer.from(b).toString('base64url');
const sha = (b) => crypto.createHash('sha256').update(b).digest();

class SoftAuthenticator {
  constructor(rpId) {
    this.rpIdHash = sha(rpId);
    this.keys = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
    this.credId = crypto.randomBytes(16);
    this.counter = 0;
  }
  create(options) {
    const jwk = this.keys.publicKey.export({ format: 'jwk' });
    const cose = new Map([[1, 2], [3, -7], [-1, 1], [-2, Buffer.from(jwk.x, 'base64url')], [-3, Buffer.from(jwk.y, 'base64url')]]);
    const idLen = Buffer.alloc(2);
    idLen.writeUInt16BE(this.credId.length);
    const authData = Buffer.concat([
      this.rpIdHash, Buffer.from([0x45]), Buffer.alloc(4), Buffer.alloc(16), idLen, this.credId, Buffer.from(isoCBOR.encode(cose)),
    ]);
    const clientData = Buffer.from(JSON.stringify({ type: 'webauthn.create', challenge: options.challenge, origin: ORIGIN, crossOrigin: false }));
    const attObj = isoCBOR.encode(new Map([['fmt', 'none'], ['attStmt', new Map()], ['authData', authData]]));
    return {
      id: b64u(this.credId), rawId: b64u(this.credId), type: 'public-key', clientExtensionResults: {},
      response: { clientDataJSON: b64u(clientData), attestationObject: b64u(attObj), transports: ['internal'] },
    };
  }
  get(options) {
    const counter = Buffer.alloc(4);
    counter.writeUInt32BE(++this.counter);
    const authData = Buffer.concat([this.rpIdHash, Buffer.from([0x05]), counter]);
    const clientData = Buffer.from(JSON.stringify({ type: 'webauthn.get', challenge: options.challenge, origin: ORIGIN, crossOrigin: false }));
    const signature = crypto.sign('sha256', Buffer.concat([authData, sha(clientData)]), this.keys.privateKey);
    return {
      id: b64u(this.credId), rawId: b64u(this.credId), type: 'public-key', clientExtensionResults: {},
      response: { clientDataJSON: b64u(clientData), authenticatorData: b64u(authData), signature: b64u(signature) },
    };
  }
}

const post = async (url, body) => {
  const res = await fetch(`${ORIGIN}${url}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  return { status: res.status, body: await res.json() };
};

before(() => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'imap-mcp-pk-'));
  ctx = createApp(loadConfig({ MAIL_MCP_TEST_MODE: '1', MAIL_USER: 'test@example.com', PUBLIC_URL: ORIGIN, DATA_DIR: dataDir }));
  server = ctx.app.listen(PORT, '127.0.0.1');
});

after(() => {
  server?.close();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

async function startAuthorize(method = 'none') {
  const reg = await post('/register', { client_name: 'Claude', redirect_uris: [REDIRECT], token_endpoint_auth_method: method });
  const verifier = b64u(crypto.randomBytes(32));
  const url = new URL(`${ORIGIN}/authorize`);
  Object.entries({ response_type: 'code', client_id: reg.body.client_id, redirect_uri: REDIRECT, code_challenge: b64u(sha(verifier)), code_challenge_method: 'S256', state: 's1' })
    .forEach(([k, v]) => url.searchParams.set(k, v));
  const html = await (await fetch(url)).text();
  return { clientId: reg.body.client_id, secret: reg.body.client_secret, verifier, pending: html.match(/data-pending="([^"]+)"/)[1] };
}

test('passkey setup needs the one-time code', async () => {
  const auth = new SoftAuthenticator('localhost');
  assert.equal((await post('/setup/options', { code: 'guess' })).status, 403);
  // Make the code the way `npm run setup -- passkey` does: in another Store, while the server runs.
  const code = createSetupCode(new Store(dataDir));
  const options = await post('/setup/options', { code });
  assert.equal(options.status, 200);
  assert.equal(options.body.rp.id, 'localhost');
  const saved = await post('/setup/verify', { code, response: auth.create(options.body) });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  // The code does not work a second time.
  assert.equal((await post('/setup/options', { code })).status, 403);
  test.auth = auth;
});

test('consent with the passkey gives a code that Claude can exchange', async () => {
  const auth = test.auth;
  const { clientId, verifier, pending } = await startAuthorize();
  const options = await post('/consent/options', { pending });
  assert.equal(options.status, 200);
  const verified = await post('/consent/verify', { pending, response: auth.get(options.body) });
  assert.equal(verified.status, 200, JSON.stringify(verified.body));
  const redirect = new URL(verified.body.redirect);
  assert.equal(redirect.origin + redirect.pathname, REDIRECT);
  assert.equal(redirect.searchParams.get('state'), 's1');
  const token = await fetch(`${ORIGIN}/token`, {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'authorization_code', code: redirect.searchParams.get('code'), code_verifier: verifier, client_id: clientId, redirect_uri: REDIRECT }),
  });
  assert.equal(token.status, 200);
  // The pending request is used up.
  assert.equal((await post('/consent/options', { pending })).status, 400);
});

test('a client that registers with client_secret_post must send its secret', async () => {
  const { clientId, secret, verifier, pending } = await startAuthorize('client_secret_post');
  assert.match(secret, /^[0-9a-f]{64}$/);
  const options = await post('/consent/options', { pending });
  const verified = await post('/consent/verify', { pending, response: test.auth.get(options.body) });
  assert.equal(verified.status, 200, JSON.stringify(verified.body));
  const code = new URL(verified.body.redirect).searchParams.get('code');
  const exchange = (extra) => fetch(`${ORIGIN}/token`, {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'authorization_code', code, code_verifier: verifier, client_id: clientId, redirect_uri: REDIRECT, ...extra }),
  });
  assert.equal((await exchange({})).status, 400);
  assert.equal((await exchange({ client_secret: 'wrong' })).status, 400);
  assert.equal((await exchange({ client_secret: secret })).status, 200);
});

test('registration refuses client_secret_basic', async () => {
  const reg = await post('/register', { redirect_uris: [REDIRECT], token_endpoint_auth_method: 'client_secret_basic' });
  assert.equal(reg.status, 400);
});

test('a different key, or a replayed answer, cannot approve', async () => {
  const stranger = new SoftAuthenticator('localhost');
  stranger.credId = test.auth.credId; // same ID, wrong private key
  const { pending } = await startAuthorize();
  const options = await post('/consent/options', { pending });
  const bad = await post('/consent/verify', { pending, response: stranger.get(options.body) });
  assert.equal(bad.status, 400);

  const second = await startAuthorize();
  const opt2 = await post('/consent/options', { pending: second.pending });
  const answer = test.auth.get(opt2.body);
  assert.equal((await post('/consent/verify', { pending: second.pending, response: answer })).status, 200);
  const third = await startAuthorize();
  await post('/consent/options', { pending: third.pending });
  // The old answer signs the old challenge, so it fails on a new request.
  assert.equal((await post('/consent/verify', { pending: third.pending, response: answer })).status, 400);
});

test('deny sends access_denied back to Claude', async () => {
  const { pending } = await startAuthorize();
  const denied = await post('/consent/deny', { pending });
  assert.equal(new URL(denied.body.redirect).searchParams.get('error'), 'access_denied');
});
