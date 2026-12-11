// OAuth 2.1 authorization server for one user.
// Claude registers with DCR, then the user approves the connection with a passkey.
// Codes and tokens are stored only as SHA-256 hashes.
import express from 'express';
import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
} from '@simplewebauthn/server';
import {
  InvalidClientMetadataError,
  InvalidGrantError,
  InvalidTokenError,
} from '@modelcontextprotocol/sdk/server/auth/errors.js';
import { randomToken, sha256 } from './store.js';

const PENDING_MS = 10 * 60 * 1000;
const SETUP_MS = 15 * 60 * 1000;

const escapeHtml = (s) =>
  String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

function isLoopback(uri) {
  try {
    const u = new URL(uri);
    return u.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname);
  } catch {
    return false;
  }
}

// The scheme and host of a redirect URI, for a log line. The rest stays out of the log.
function redirectLabel(uri) {
  try {
    const u = new URL(uri);
    return `${u.protocol}//${u.host}`;
  } catch {
    return 'invalid';
  }
}

export function redirectAllowed(config, uri) {
  return config.allowedRedirects.includes(uri) || (config.allowLoopbackRedirects && isLoopback(uri));
}

export class SingleUserOAuthProvider {
  constructor({ config, store, log }) {
    this.config = config;
    this.store = store;
    this.log = log;
    this.pending = new Map();
    this.rpID = config.publicUrl.hostname;
    this.origin = config.publicUrl.origin;

    const provider = this;
    this.clientsStore = {
      getClient(clientId) {
        return provider.store.data.clients[clientId];
      },
      registerClient(client) {
        const uris = client.redirect_uris || [];
        if (!uris.length || !uris.every((u) => redirectAllowed(config, String(u)))) {
          const bad = uris.map(String).find((u) => !redirectAllowed(config, u));
          provider.log('oauth.register', 'rejected', bad ? `redirect ${redirectLabel(bad)}` : 'no redirect');
          throw new InvalidClientMetadataError('This server accepts only the Claude callback URL.');
        }
        // Claude registers with "client_secret_post", so the SDK gives it a secret that it sends to /token.
        // A client that asks for "none" uses PKCE alone. The SDK reads the secret only from the form
        // body, so "client_secret_basic" cannot work here.
        const method = client.token_endpoint_auth_method || 'none';
        if (method !== 'none' && method !== 'client_secret_post') {
          provider.log('oauth.register', 'rejected', `auth ${method}`);
          throw new InvalidClientMetadataError('Use token_endpoint_auth_method "client_secret_post" or "none".');
        }
        const full = {
          ...client,
          token_endpoint_auth_method: method,
          client_id: `client_${randomToken(16)}`,
          client_id_issued_at: Math.floor(Date.now() / 1000),
        };
        if (method === 'none') {
          delete full.client_secret;
          delete full.client_secret_expires_at;
        } else if (!full.client_secret) {
          throw new InvalidClientMetadataError('No client secret was made.');
        }
        provider.store.data.clients[full.client_id] = full;
        provider.store.save();
        provider.log('oauth.register', 'ok');
        return full;
      },
    };
  }

  // Step 1 of the flow: show the consent page. The passkey check happens on that page.
  async authorize(client, params, res) {
    const id = randomToken(24);
    this.pending.set(id, { client, params, expiresAt: Date.now() + PENDING_MS });
    for (const [key, p] of this.pending) if (p.expiresAt < Date.now()) this.pending.delete(key);
    const redirectHost = new URL(params.redirectUri).host;
    const name = client.client_name || 'An unnamed client';
    const ready = this.store.data.passkeys.length > 0;
    res.setHeader('Cache-Control', 'no-store');
    res.type('html').send(`<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Connect your mail to Claude</title><link rel="stylesheet" href="/static/style.css"></head>
<body><main data-pending="${escapeHtml(id)}">
<h1>Connect your mail to Claude</h1>
<p><strong>${escapeHtml(name)}</strong> asks for access to the mailbox <strong>${escapeHtml(this.config.account)}</strong>.</p>
<p>It can read mail, save drafts, and send a saved draft. After approval, it returns to <strong>${escapeHtml(redirectHost)}</strong>.</p>
${ready ? '' : '<p class="warn">No passkey is set up. Run <code>npm run setup -- passkey</code> on the server first.</p>'}
<p class="buttons"><button id="approve" ${ready ? '' : 'disabled'}>Approve with passkey</button>
<button id="deny" class="secondary">Deny</button></p>
<p id="status" role="status"></p>
</main>
<script src="/static/webauthn.js"></script><script src="/static/consent.js"></script></body></html>`);
  }

  issueCode(pending) {
    const code = randomToken(32);
    this.store.data.codes[sha256(code)] = {
      clientId: pending.client.client_id,
      codeChallenge: pending.params.codeChallenge,
      redirectUri: pending.params.redirectUri,
      resource: pending.params.resource?.href,
      scopes: pending.params.scopes || [],
      expiresAt: Date.now() + this.config.tokens.codeSeconds * 1000,
    };
    this.store.save();
    const url = new URL(pending.params.redirectUri);
    url.searchParams.set('code', code);
    if (pending.params.state) url.searchParams.set('state', pending.params.state);
    return url.href;
  }

  denyRedirect(pending) {
    const url = new URL(pending.params.redirectUri);
    url.searchParams.set('error', 'access_denied');
    if (pending.params.state) url.searchParams.set('state', pending.params.state);
    return url.href;
  }

  async challengeForAuthorizationCode(client, code) {
    const entry = this.store.data.codes[sha256(code)];
    if (!entry || entry.clientId !== client.client_id || entry.expiresAt < Date.now()) {
      throw new InvalidGrantError('The authorization code is not valid.');
    }
    return entry.codeChallenge;
  }

  async exchangeAuthorizationCode(client, code, _verifier, redirectUri) {
    const hash = sha256(code);
    const entry = this.store.data.codes[hash];
    // The code works only once.
    delete this.store.data.codes[hash];
    if (!entry || entry.clientId !== client.client_id || entry.expiresAt < Date.now()) {
      this.store.save();
      throw new InvalidGrantError('The authorization code is not valid.');
    }
    if (redirectUri && redirectUri !== entry.redirectUri) {
      this.store.save();
      throw new InvalidGrantError('The redirect URI does not match.');
    }
    return this.issueTokens(client.client_id, entry.scopes, entry.resource, randomToken(12));
  }

  async exchangeRefreshToken(client, refreshToken) {
    const hash = sha256(refreshToken);
    const entry = this.store.data.refreshTokens[hash];
    if (!entry || entry.clientId !== client.client_id || entry.expiresAt < Date.now()) {
      throw new InvalidGrantError('The refresh token is not valid.');
    }
    if (entry.used) {
      // A rotated token came back. Someone may have a copy, so end the whole grant.
      this.revokeFamily(entry.family);
      this.log('oauth.refresh_reuse', 'revoked');
      throw new InvalidGrantError('The refresh token is not valid.');
    }
    entry.used = true;
    return this.issueTokens(client.client_id, entry.scopes, entry.resource, entry.family);
  }

  issueTokens(clientId, scopes, resource, family) {
    const access = randomToken(32);
    const refresh = randomToken(32);
    const now = Date.now();
    const { accessSeconds, refreshSeconds } = this.config.tokens;
    this.store.data.accessTokens[sha256(access)] = {
      clientId, scopes, resource, family, expiresAt: now + accessSeconds * 1000,
    };
    this.store.data.refreshTokens[sha256(refresh)] = {
      clientId, scopes, resource, family, used: false, expiresAt: now + refreshSeconds * 1000,
    };
    this.store.save();
    return {
      access_token: access,
      token_type: 'Bearer',
      expires_in: accessSeconds,
      refresh_token: refresh,
      scope: scopes.join(' ') || undefined,
    };
  }

  revokeFamily(family) {
    for (const key of ['accessTokens', 'refreshTokens']) {
      for (const [hash, entry] of Object.entries(this.store.data[key])) {
        if (entry.family === family) delete this.store.data[key][hash];
      }
    }
    this.store.save();
  }

  async verifyAccessToken(token) {
    const entry = this.store.data.accessTokens[sha256(token)];
    if (!entry || entry.expiresAt < Date.now()) throw new InvalidTokenError('The access token is not valid.');
    return {
      token,
      clientId: entry.clientId,
      scopes: entry.scopes,
      expiresAt: Math.floor(entry.expiresAt / 1000),
      resource: entry.resource ? new URL(entry.resource) : this.config.mcpUrl,
    };
  }

  async revokeToken(client, { token }) {
    const hash = sha256(token);
    const entry = this.store.data.accessTokens[hash] || this.store.data.refreshTokens[hash];
    if (entry && entry.clientId === client.client_id) this.revokeFamily(entry.family);
  }

  // Routes for the consent page and the one-time passkey setup.
  router() {
    const r = express.Router();
    const body = express.json({ limit: '64kb' });

    const takePending = (id) => {
      const p = this.pending.get(id);
      if (!p || p.expiresAt < Date.now()) return null;
      return p;
    };

    r.post('/consent/options', body, async (req, res) => {
      const p = takePending(req.body?.pending);
      if (!p || !this.store.data.passkeys.length) return res.status(400).json({ error: 'expired' });
      const options = await generateAuthenticationOptions({
        rpID: this.rpID,
        userVerification: 'required',
        allowCredentials: this.store.data.passkeys.map((k) => ({ id: k.id, transports: k.transports })),
      });
      p.challenge = options.challenge;
      res.json(options);
    });

    r.post('/consent/verify', body, async (req, res) => {
      const p = takePending(req.body?.pending);
      if (!p?.challenge) return res.status(400).json({ error: 'expired' });
      const response = req.body.response;
      const key = this.store.data.passkeys.find((k) => k.id === response?.id);
      if (!key) return res.status(400).json({ error: 'unknown passkey' });
      try {
        const result = await verifyAuthenticationResponse({
          response,
          expectedChallenge: p.challenge,
          expectedOrigin: this.origin,
          expectedRPID: this.rpID,
          requireUserVerification: true,
          credential: {
            id: key.id,
            publicKey: Buffer.from(key.publicKey, 'base64url'),
            counter: key.counter,
            transports: key.transports,
          },
        });
        if (!result.verified) throw new Error('not verified');
        key.counter = result.authenticationInfo.newCounter;
        this.pending.delete(req.body.pending);
        this.log('oauth.consent', 'approved');
        res.json({ redirect: this.issueCode(p) });
      } catch {
        this.log('oauth.consent', 'failed');
        res.status(400).json({ error: 'The passkey check failed.' });
      }
    });

    r.post('/consent/deny', body, (req, res) => {
      const p = takePending(req.body?.pending);
      if (!p) return res.status(400).json({ error: 'expired' });
      this.pending.delete(req.body.pending);
      this.log('oauth.consent', 'denied');
      res.json({ redirect: this.denyRedirect(p) });
    });

    const setupValid = (code) => {
      const s = this.store.data.setupCode;
      return Boolean(code && s && s.expiresAt > Date.now() && s.hash === sha256(String(code)));
    };

    r.get('/setup', (_req, res) => {
      res.setHeader('Cache-Control', 'no-store');
      res.type('html').send(`<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Set up a passkey</title><link rel="stylesheet" href="/static/style.css"></head>
<body><main>
<h1>Set up a passkey</h1>
<p>This passkey approves Claude's access to <strong>${escapeHtml(this.config.account)}</strong>.</p>
<p><label>Setup code <input id="code" autocomplete="one-time-code"></label></p>
<p class="buttons"><button id="register">Create passkey</button></p>
<p id="status" role="status"></p>
</main>
<script src="/static/webauthn.js"></script><script src="/static/setup.js"></script></body></html>`);
    });

    r.post('/setup/options', body, async (req, res) => {
      if (!setupValid(req.body?.code)) return res.status(403).json({ error: 'The setup code is not valid.' });
      const options = await generateRegistrationOptions({
        rpName: 'Mail for Claude',
        rpID: this.rpID,
        userName: this.config.account,
        attestationType: 'none',
        excludeCredentials: this.store.data.passkeys.map((k) => ({ id: k.id, transports: k.transports })),
        authenticatorSelection: { residentKey: 'preferred', userVerification: 'required' },
      });
      this.store.data.setupCode.challenge = options.challenge;
      res.json(options);
    });

    r.post('/setup/verify', body, async (req, res) => {
      if (!setupValid(req.body?.code) || !this.store.data.setupCode.challenge) {
        return res.status(403).json({ error: 'The setup code is not valid.' });
      }
      try {
        const result = await verifyRegistrationResponse({
          response: req.body.response,
          expectedChallenge: this.store.data.setupCode.challenge,
          expectedOrigin: this.origin,
          expectedRPID: this.rpID,
          requireUserVerification: true,
        });
        if (!result.verified) throw new Error('not verified');
        const { credential } = result.registrationInfo;
        this.store.data.passkeys.push({
          id: credential.id,
          publicKey: Buffer.from(credential.publicKey).toString('base64url'),
          counter: credential.counter,
          transports: credential.transports,
          createdAt: new Date().toISOString(),
        });
        // The setup code works for one passkey only.
        this.store.data.setupCode = null;
        this.store.save();
        this.log('setup.passkey', 'added');
        res.json({ ok: true });
      } catch {
        this.log('setup.passkey', 'failed');
        res.status(400).json({ error: 'The passkey was not saved.' });
      }
    });

    return r;
  }
}

export function createSetupCode(store) {
  const code = randomToken(9);
  store.data.setupCode = { hash: sha256(code), expiresAt: Date.now() + SETUP_MS };
  store.save();
  return code;
}

export { SETUP_MS };
