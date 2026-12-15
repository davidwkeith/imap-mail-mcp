# imap-mail-mcp

A remote [MCP](https://modelcontextprotocol.io) server that gives Claude access to one mail account over IMAP and SMTP. The defaults are for iCloud Mail, but it works with any mail service that lets you sign in to IMAP and SMTP with a password or an app password.

- Claude can read, search and organize mail (move, copy, flag, delete, and manage mailboxes), and save drafts.
- Claude can send only a draft that is already in your Drafts mailbox. Set `send_draft` to "Needs approval" in Claude, so that you approve each send. Also set `delete_messages` and `delete_mailbox` to "Needs approval", because they can lose mail.
- The app password stays in the macOS Keychain, or in a file that only you can read.
- Claude signs in with OAuth. You approve the connection with a passkey.

It runs on a computer that you control. Claude reaches it at a public HTTPS address, for example through a Cloudflare Tunnel.

## Tools

| Tool | Does | Changes mail |
| --- | --- | --- |
| `list_mailboxes` | Lists mailboxes with counts | No |
| `search_messages` | Searches one mailbox by text, sender, date, flags or size, 25 results a page | No |
| `get_message` | Reads one message as plain text, cut at 32 KB. If the plain-text part is only style rules, it uses the HTML part | No (the message stays unread) |
| `get_headers` | Reads the raw headers of one message, for example SPF, DKIM and DMARC results | No |
| `get_thread` | Lists the messages of one thread | No |
| `get_attachment` | Gets one attachment, 2 MB at most | No |
| `move_messages` | Moves up to 500 messages to another mailbox | Moves mail |
| `copy_messages` | Copies up to 500 messages to another mailbox | Adds copies |
| `set_flags` | Adds or removes `\Seen`, `\Flagged`, `\Answered` or a keyword | Changes flags |
| `delete_messages` | Moves messages to Trash. In Trash, or with `permanent`, deletes them for good | Can lose mail |
| `create_mailbox` | Makes a mailbox | Adds a mailbox |
| `rename_mailbox` | Renames a mailbox, but not INBOX or a special mailbox | Renames a mailbox |
| `delete_mailbox` | Deletes an empty mailbox, but not INBOX or a special mailbox | Deletes a mailbox |
| `create_draft` | Saves a plain-text draft in Drafts, with up to 10 attachments (2 MB together) | Adds a draft |
| `send_draft` | Sends a saved draft by its UID, copies it to Sent, moves the draft to Trash | Sends mail |

The server finds Drafts, Sent and Trash by their IMAP special-use flags. If the server has no flags, it looks for the usual names, for example "Sent Messages", "Sent" and "Sent Items".

### Attachments in a draft

`create_draft` takes an `attachments` list. Each item has a file name, the file as base64, and a content type if you want to set it:

```json
"attachments": [
  { "filename": "evidence.pdf", "contentType": "application/pdf", "content": "JVBERi0xLjQK..." }
]
```

The server is remote, so it cannot read files on Claude's side. Claude sends the bytes. If you leave out `contentType`, the server finds it from the file name. The result lists each file with its name, type and size, so you can check them before `send_draft`. `send_draft` sends the draft as it is saved, with its attachments.

## Requirements

- macOS or Linux, with Node 20 or later.
- A mail account with IMAP and SMTP access and an app password. Services that allow only OAuth sign-in for IMAP do not work yet.
- A public HTTPS host name that forwards to this server. The steps below use a [Cloudflare Tunnel](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/). Any HTTPS reverse proxy works.

## Settings

The server reads its settings from environment variables. The service files in `deploy/` set them.

| Variable | Default | Meaning |
| --- | --- | --- |
| `MAIL_USER` | (required) | The IMAP and SMTP user name. Also the Keychain account name. |
| `MAIL_FROM` | `MAIL_USER` | The address your drafts come from. |
| `PUBLIC_URL` | (required) | The public HTTPS address of this server, for example `https://mail.example.com`. |
| `MAIL_PASSWORD_FILE` | (none) | A file that holds the app password. Required on Linux. |
| `IMAP_HOST`, `IMAP_PORT` | `imap.mail.me.com`, `993` | The IMAP server. |
| `IMAP_SECURE` | `1` | `0` turns off TLS. Use it only for a local test server. |
| `IMAP_USER` | `MAIL_USER` | Set it only if the IMAP user name is different. |
| `SMTP_HOST`, `SMTP_PORT` | `smtp.mail.me.com`, `587` | The SMTP server. |
| `SMTP_SECURE` | `0` | `1` for implicit TLS, usually on port 465. With `0`, the server must offer STARTTLS. |
| `PORT` | `8787` | The local port. The server listens on 127.0.0.1 only. |
| `DATA_DIR` | `~/Library/Application Support/imap-mail-mcp` on macOS, `~/.local/share/imap-mail-mcp` on Linux | Where the OAuth and passkey state is kept. |
| `SENDS_PER_DAY` | `20` | The most drafts `send_draft` can send in one day. |
| `CALLS_PER_MINUTE` | `60` | The most tool calls in one minute. |
| `ATTACHMENT_MAX_BYTES` | `2097152` (2 MB) | The largest file that `get_attachment` returns, and the most that the attachments of one `create_draft` can be together. |

### iCloud Mail

- Make an app password at [account.apple.com](https://account.apple.com) > Sign-In and Security > App-Specific Passwords.
- `MAIL_USER` is your @icloud.com, @me.com or @mac.com address. An address on a custom email domain may not work as the user name, even if you use it to sign in to your Apple Account. See Apple's [iCloud Mail server settings](https://support.apple.com/102525). If the sign-in fails, set `IMAP_USER` to the part before the @.
- To send from your [custom email domain](https://support.apple.com/102540), set `MAIL_FROM` to that address.
- You need not set the server variables. The defaults are iCloud's.

### Other mail services

Set `IMAP_HOST`, `IMAP_PORT`, `SMTP_HOST`, `SMTP_PORT` and `SMTP_SECURE` from your service's IMAP and SMTP settings. Most services need an app password when two-factor sign-in is on.

## Install

1. Get the code and install it:

   ```sh
   git clone https://github.com/davidwkeith/imap-mail-mcp.git
   cd imap-mail-mcp
   npm ci --omit=dev
   ```

2. Set the settings for this shell. Use your own values:

   ```sh
   export MAIL_USER=you@icloud.com
   export MAIL_FROM=you@example.com   # optional
   export PUBLIC_URL=https://mail.example.com
   ```

   For a service other than iCloud, also export the `IMAP_*` and `SMTP_*` settings.

3. Save the app password.

   - **macOS:** `npm run setup -- password` saves it in your login Keychain. It asks for the password, so the password does not go into your shell history.
   - **Linux:** put the password in a file that only you can read:

     ```sh
     mkdir -p ~/.config/imap-mail-mcp
     install -m 600 /dev/null ~/.config/imap-mail-mcp/password
     # Open the file in an editor and paste the app password.
     export MAIL_PASSWORD_FILE=~/.config/imap-mail-mcp/password
     ```

4. Test the sign-in:

   ```sh
   npm run setup -- check
   ```

5. Run the server as a service.

   - **macOS** (a LaunchAgent, so that it can read your Keychain):

     ```sh
     sed -e "s#__NODE__#$(command -v node)#g" -e "s#__REPO__#$PWD#g" -e "s#__HOME__#$HOME#g" \
         -e "s#__MAIL_USER__#$MAIL_USER#g" -e "s#__MAIL_FROM__#${MAIL_FROM:-$MAIL_USER}#g" \
         -e "s#__PUBLIC_URL__#$PUBLIC_URL#g" \
       deploy/macos/imap-mail-mcp.plist > ~/Library/LaunchAgents/local.imap-mail-mcp.plist
     launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/local.imap-mail-mcp.plist
     ```

     Add the other variables you set to the plist's `EnvironmentVariables`.

   - **Linux** (a systemd user service):

     ```sh
     mkdir -p ~/.config/systemd/user
     sed -e "s#__NODE__#$(command -v node)#g" -e "s#__REPO__#$PWD#g" \
         -e "s#__MAIL_USER__#$MAIL_USER#g" -e "s#__MAIL_FROM__#${MAIL_FROM:-$MAIL_USER}#g" \
         -e "s#__PUBLIC_URL__#$PUBLIC_URL#g" \
       deploy/linux/imap-mail-mcp.service > ~/.config/systemd/user/imap-mail-mcp.service
     systemctl --user daemon-reload
     systemctl --user enable --now imap-mail-mcp
     ```

     Add the other variables you set as `Environment=` lines.

   Then check it:

   ```sh
   curl -s http://127.0.0.1:8787/healthz
   ```

6. Make the public HTTPS address. With a Cloudflare Tunnel, the host name comes from `PUBLIC_URL`. First make sure that no other DNS record uses this host name, because the route command adds a CNAME record for it.

   ```sh
   MCP_HOST="${PUBLIC_URL#https://}"
   cloudflared tunnel login
   cloudflared tunnel create imap-mail-mcp
   cloudflared tunnel route dns imap-mail-mcp "$MCP_HOST"
   ```

   `tunnel create` shows the tunnel ID. Write the tunnel configuration to its own file, so that other tunnels and `~/.cloudflared/config.yml` stay as they are:

   ```sh
   TUNNEL_ID=paste-the-tunnel-id-here
   sed -e "s#__HOSTNAME__#$MCP_HOST#g" -e "s#__HOME__#$HOME#g" -e "s#__TUNNEL_ID__#$TUNNEL_ID#g" \
     deploy/cloudflare/cloudflared-config.yml > ~/.cloudflared/imap-mail-mcp.yml
   ```

   Test the tunnel in the foreground. While it runs, `https://$MCP_HOST/healthz` must answer. Then stop it with Control-C.

   ```sh
   cloudflared tunnel --config ~/.cloudflared/imap-mail-mcp.yml run imap-mail-mcp
   ```

   Run the tunnel as a service:

   - **macOS:**

     ```sh
     sed -e "s#__CLOUDFLARED__#$(command -v cloudflared)#g" -e "s#__HOME__#$HOME#g" \
       deploy/macos/imap-mail-mcp-tunnel.plist > ~/Library/LaunchAgents/local.imap-mail-mcp-tunnel.plist
     launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/local.imap-mail-mcp-tunnel.plist
     ```

   - **Linux:**

     ```sh
     sed -e "s#__CLOUDFLARED__#$(command -v cloudflared)#g" \
       deploy/linux/imap-mail-mcp-tunnel.service > ~/.config/systemd/user/imap-mail-mcp-tunnel.service
     systemctl --user daemon-reload
     systemctl --user enable --now imap-mail-mcp-tunnel
     ```

   `cloudflared tunnel info imap-mail-mcp` then shows the tunnel's connections.

7. Optional: add the Cloudflare WAF rule in `deploy/cloudflare/waf-rule.txt`. It lets only Anthropic's IP addresses reach the MCP and token endpoints.

8. Add a passkey:

   ```sh
   npm run setup -- passkey
   ```

   Open the `/setup` address that it shows, type the code, and save the passkey on your phone or computer.

9. In Claude, open Settings > Connectors > Add custom connector. Use your `PUBLIC_URL` with `/mcp` at the end, for example `https://mail.example.com/mcp`. Approve with your passkey. Then set `send_draft` to "Needs approval".

## Update

Get the new code and restart the server. Run these commands in the folder where you cloned the repo:

```sh
git pull --ff-only
npm ci --omit=dev
```

Then restart the server:

- macOS: `launchctl kickstart -k gui/$(id -u)/local.imap-mail-mcp`
- Linux: `systemctl --user restart imap-mail-mcp`

The tunnel does not need a restart. Make sure that `https://$MCP_HOST/healthz` answers. If it does not, look in the [logs](#logs).

A Claude chat that is already open keeps the tools that it loaded when it started. Start a new chat to use changed tools.

## Sign Claude out

Any one of these works:

- Run `npm run setup -- revoke`. The running server sees the change at its next request.
- Delete the app password at your mail service.
- Stop the tunnel.

## Logs

There is one JSON line for each event: the time, the event name, a status and a short code. The log holds no mail text, addresses or secrets.

- macOS: `~/Library/Logs/imap-mail-mcp.log` (server) and `~/Library/Logs/imap-mail-mcp-tunnel.log` (tunnel)
- Linux: `journalctl --user -u imap-mail-mcp` and `journalctl --user -u imap-mail-mcp-tunnel`

## Test

The mail tests use a [GreenMail](https://greenmail-mail-test.github.io/greenmail/) test server.

```sh
npm ci
docker run -d --name greenmail --network host \
  -e GREENMAIL_OPTS="-Dgreenmail.setup.test.all -Dgreenmail.hostname=127.0.0.1 -Dgreenmail.auth.disabled=false -Dgreenmail.users=test:test@example.com,friend:friend@example.com,other:other@example.com -Dgreenmail.users.login=email" \
  greenmail/standalone:2.1.5
npm test
```

`test/passkey.test.js` uses a software authenticator in place of a real passkey. It, `test/config.test.js`, `test/body.test.js` and `test/attachments.test.js` need no mail server.

## License

MIT. See [LICENSE](LICENSE).
