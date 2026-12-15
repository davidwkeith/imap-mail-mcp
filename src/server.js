// HTTP entry point. It listens on 127.0.0.1 only. A tunnel or reverse proxy forwards PUBLIC_URL to it.
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { mcpAuthRouter, getOAuthProtectedResourceMetadataUrl } from '@modelcontextprotocol/sdk/server/auth/router.js';
import { requireBearerAuth } from '@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js';
import { loadConfig } from './config.js';
import { Store } from './store.js';
import { SingleUserOAuthProvider } from './oauth.js';
import { Mail } from './mail.js';
import { registerTools } from './tools.js';

const here = path.dirname(fileURLToPath(import.meta.url));

// Logs hold only an event name, a status and a short code. No mail, no addresses, no secrets.
export function log(event, status, code) {
  const line = { t: new Date().toISOString(), event, status };
  if (code !== undefined) line.code = String(code).slice(0, 40);
  console.log(JSON.stringify(line));
}

function rateLimit(perMinute) {
  const hits = new Map();
  return (req, res, next) => {
    const key = req.auth?.token ? `t:${req.auth.clientId}` : `ip:${req.ip}`;
    const now = Date.now();
    const entry = hits.get(key);
    if (!entry || now - entry.start > 60_000) {
      hits.set(key, { start: now, count: 1 });
      return next();
    }
    if (++entry.count > perMinute) {
      log('mcp.rate_limit', 'blocked');
      return res.status(429).json({ jsonrpc: '2.0', error: { code: -32000, message: 'Too many requests.' }, id: null });
    }
    next();
  };
}

export function createApp(config = loadConfig()) {
  const store = new Store(config.dataDir);
  const provider = new SingleUserOAuthProvider({ config, store, log });
  const mail = new Mail(config, { log });

  const app = express();
  app.disable('x-powered-by');
  // cloudflared connects from localhost and sets X-Forwarded-For.
  app.set('trust proxy', 'loopback');
  app.use((_req, res, next) => {
    res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    next();
  });

  // Pick up changes that the setup command made to the state file (a new setup code, revoke).
  app.use((_req, _res, next) => {
    store.refresh();
    next();
  });

  app.get('/healthz', (_req, res) => res.json({ ok: true }));
  app.use('/static', express.static(path.join(here, '..', 'public'), { maxAge: '1h' }));
  app.get('/static/webauthn.js', (_req, res) =>
    res.sendFile(path.join(here, '..', 'node_modules', '@simplewebauthn', 'browser', 'dist', 'bundle', 'index.umd.min.js')));

  // One line for each request to the sign-in endpoints, so that a request that never arrives
  // (a firewall rule, a tunnel fault) is easy to tell from one that the server refused.
  app.use((req, res, next) => {
    const p = req.path;
    if (p.startsWith('/.well-known/') || ['/register', '/authorize', '/token', '/revoke'].includes(p)) {
      res.on('finish', () => log('http', res.statusCode, p));
    }
    next();
  });
  app.use(mcpAuthRouter({
    provider,
    issuerUrl: config.publicUrl,
    resourceServerUrl: config.mcpUrl,
    resourceName: 'Mail',
    // The secret lasts as long as the client. Revoke ends both.
    clientRegistrationOptions: { clientSecretExpirySeconds: 0 },
  }));
  app.use(provider.router());

  const bearer = requireBearerAuth({
    verifier: provider,
    resourceMetadataUrl: getOAuthProtectedResourceMetadataUrl(config.mcpUrl),
    expectedResource: config.mcpUrl,
  });

  const handle = async (req, res) => {
    // Stateless mode: one server and one transport for each request.
    const server = new McpServer({ name: 'imap-mail', version: '0.1.0' });
    registerTools(server, { mail, config, store, log });
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on('close', () => {
      transport.close();
      server.close();
    });
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  };

  // Room for create_draft: its attachments as base64 (4 bytes for each 3), plus the body and the rest.
  const bodyLimit = Math.max(1024 * 1024, Math.ceil(config.limits.attachmentBytes / 3) * 4 + 512 * 1024);
  app.post('/mcp', bearer, rateLimit(config.limits.callsPerMinute), express.json({ limit: bodyLimit }), (req, res) => {
    handle(req, res).catch((err) => {
      console.error(err);
      if (!res.headersSent) res.status(500).json({ jsonrpc: '2.0', error: { code: -32603, message: 'Internal error' }, id: null });
    });
  });
  app.all('/mcp', bearer, (_req, res) => res.status(405).set('Allow', 'POST').end());

  return { app, store, provider, config };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const { app, config } = createApp();
  app.listen(config.port, config.host, () => {
    log('server.start', 'ok');
    console.log(`Listening on http://${config.host}:${config.port} for ${config.publicUrl.href}`);
  });
}
