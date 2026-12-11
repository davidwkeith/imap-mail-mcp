// Settings come from environment variables. The launchd plist sets them.
import os from 'node:os';
import path from 'node:path';

function required(env, name) {
  const value = env[name];
  if (!value) throw new Error(`Set the ${name} environment variable.`);
  return value;
}

function defaultDataDir() {
  if (process.platform === 'darwin') return path.join(os.homedir(), 'Library', 'Application Support', 'icloud-mail-mcp');
  return path.join(process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share'), 'icloud-mail-mcp');
}

export function loadConfig(env = process.env) {
  const testMode = env.ICLOUD_MCP_TEST_MODE === '1';
  // The public HTTPS address of this server, for example https://mail.example.com.
  const publicUrl = new URL(env.PUBLIC_URL || (testMode ? 'http://127.0.0.1:8787' : required(env, 'PUBLIC_URL')));
  // ICLOUD_USER and ICLOUD_FROM are older names for MAIL_USER and MAIL_FROM.
  const account = env.MAIL_USER || env.ICLOUD_USER || (testMode ? 'test@example.com' : required(env, 'MAIL_USER'));
  return {
    publicUrl,
    // The MCP endpoint. Claude connects to this URL.
    mcpUrl: new URL('/mcp', publicUrl),
    host: env.HOST || '127.0.0.1',
    port: Number(env.PORT || 8787),
    dataDir: env.DATA_DIR || defaultDataDir(),
    // The user name for the IMAP and SMTP sign-in. For iCloud Mail, this is your
    // @icloud.com, @me.com or @mac.com address.
    account,
    // The address your drafts come from. It can be any address that your mail service lets
    // you send from, for example an address on a custom email domain. The default is MAIL_USER.
    from: (env.MAIL_FROM || env.ICLOUD_FROM || '').trim() || account,
    // Where the app password is. On macOS the default is the login Keychain.
    // Elsewhere, set MAIL_PASSWORD_FILE to a file that only you can read.
    passwordFile: env.MAIL_PASSWORD_FILE || undefined,
    keychainService: env.KEYCHAIN_SERVICE || 'icloud-mail-mcp',
    imap: {
      // Set IMAP_USER only if the IMAP user name is not MAIL_USER. iCloud Mail also accepts
      // the part of the address before the @.
      user: env.IMAP_USER || undefined,
      // The defaults are iCloud Mail's servers.
      host: env.IMAP_HOST || 'imap.mail.me.com',
      port: Number(env.IMAP_PORT || 993),
      secure: env.IMAP_SECURE !== '0',
    },
    smtp: {
      host: env.SMTP_HOST || 'smtp.mail.me.com',
      port: Number(env.SMTP_PORT || 587),
      // SMTP_SECURE=1 for implicit TLS (usually port 465). Otherwise the server must offer STARTTLS.
      secure: env.SMTP_SECURE === '1',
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
