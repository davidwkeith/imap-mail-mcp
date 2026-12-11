// Settings come from environment variables. The launchd plist sets them.
import os from 'node:os';
import path from 'node:path';

function required(name) {
  const value = process.env[name];
  if (!value) throw new Error(`Set the ${name} environment variable.`);
  return value;
}

export function loadConfig(env = process.env) {
  const publicUrl = new URL(env.PUBLIC_URL || 'https://studio.dwk.io');
  const testMode = env.ICLOUD_MCP_TEST_MODE === '1';
  const account = testMode ? env.ICLOUD_USER || 'test@example.com' : required('ICLOUD_USER');
  return {
    publicUrl,
    // The MCP endpoint. Claude connects to this URL.
    mcpUrl: new URL('/mcp', publicUrl),
    host: env.HOST || '127.0.0.1',
    port: Number(env.PORT || 8787),
    dataDir: env.DATA_DIR || path.join(os.homedir(), 'Library', 'Application Support', 'icloud-mail-mcp'),
    // The address you sign in to iCloud Mail with: your @icloud.com, @me.com or @mac.com address.
    account,
    // The address your drafts come from. It can be any address that iCloud Mail lets you
    // send from, for example an address on your custom email domain. The default is ICLOUD_USER.
    from: (env.ICLOUD_FROM || '').trim() || account,
    keychainService: env.KEYCHAIN_SERVICE || 'icloud-mail-mcp',
    imap: {
      // iCloud accepts the full address. If it does not, set IMAP_USER to the name before the @.
      user: env.IMAP_USER || undefined,
      host: env.IMAP_HOST || 'imap.mail.me.com',
      port: Number(env.IMAP_PORT || 993),
      secure: env.IMAP_SECURE !== '0',
    },
    smtp: {
      host: env.SMTP_HOST || 'smtp.mail.me.com',
      port: Number(env.SMTP_PORT || 587),
    },
    limits: {
      callsPerMinute: Number(env.CALLS_PER_MINUTE || 60),
      sendsPerDay: Number(env.SENDS_PER_DAY || 20),
      searchMax: 25,
      bodyBytes: 32 * 1024,
      attachmentBytes: Number(env.ATTACHMENT_MAX_BYTES || 2 * 1024 * 1024),
    },
    tokens: {
      accessSeconds: 60 * 60,
      refreshSeconds: 30 * 24 * 60 * 60,
      codeSeconds: 5 * 60,
    },
    // Only these redirect URIs can register as OAuth clients.
    allowedRedirects: [
      'https://claude.ai/api/mcp/auth_callback',
      'https://claude.com/api/mcp/auth_callback',
    ],
    allowLoopbackRedirects: env.ALLOW_LOOPBACK_REDIRECTS !== '0',
    testMode,
  };
}
