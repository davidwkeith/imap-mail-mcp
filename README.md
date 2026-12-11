# iCloud Mail for Claude

A remote MCP server that gives Claude access to one iCloud Mail account. It runs on your Mac and Claude reaches it through a Cloudflare Tunnel.

- Claude can read mail and save drafts.
- Claude can send only a draft that is already in your Drafts mailbox. Set `send_draft` to "Needs approval" in Claude, so that you approve each send.
- The iCloud app-specific password stays in the macOS Keychain.
- Claude signs in with OAuth. You approve the connection with a passkey.

Design: [iCloud Mail connector spec](https://claude.ai/artifact/AjPBMk7eka5k6HNzumjebm).

## Tools

| Tool | Does | Changes mail |
| --- | --- | --- |
| `list_mailboxes` | Lists mailboxes with counts | No |
| `search_messages` | Searches one mailbox, 25 results at most | No |
| `get_message` | Reads one message as plain text, cut at 32 KB | No (the message stays unread) |
| `get_thread` | Lists the messages of one thread | No |
| `get_attachment` | Gets one attachment, 2 MB at most | No |
| `create_draft` | Saves a draft in Drafts | Adds a draft |
| `send_draft` | Sends a saved draft by its UID, copies it to Sent, moves the draft to Trash | Sends mail |

## Install on the Mac Studio

You need Homebrew, Node 20 or later, `cloudflared`, and the dwk.io zone in Cloudflare.

1. Install the tools and the code:

   ```sh
   brew install node cloudflared
   cd ~/Developer/icloud-mail-mcp
   npm ci --omit=dev
   ```

2. Make an app-specific password at [account.apple.com](https://account.apple.com) > Sign-In and Security > App-Specific Passwords. Name it "Claude Mail".

3. Save the password in the Keychain and test the sign-in. `ICLOUD_USER` is the address you sign in to iCloud Mail with: your @icloud.com, @me.com or @mac.com address. An address on a custom email domain may not work here, even if you use it to sign in to your Apple Account. See Apple's [iCloud Mail server settings](https://support.apple.com/102525).

   ```sh
   export ICLOUD_USER=you@icloud.com
   npm run setup -- password
   npm run setup -- check
   ```

   If the check fails, set `IMAP_USER` to the part before the @ and try again.

   `ICLOUD_FROM` is the address your drafts come from. Set it if you send from another address, for example one on your [custom email domain](https://support.apple.com/102540). If you do not set it, drafts come from `ICLOUD_USER`.

   ```sh
   export ICLOUD_FROM=you@example.com
   ```

4. Install the LaunchAgent:

   ```sh
   sed -e "s#__REPO__#$PWD#g" -e "s#__HOME__#$HOME#g" -e "s#__ICLOUD_USER__#$ICLOUD_USER#g" -e "s#__ICLOUD_FROM__#${ICLOUD_FROM:-$ICLOUD_USER}#g" \
     deploy/io.dwk.icloud-mail-mcp.plist > ~/Library/LaunchAgents/io.dwk.icloud-mail-mcp.plist
   launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/io.dwk.icloud-mail-mcp.plist
   curl -s http://127.0.0.1:8787/healthz
   ```

   If `node` is not at `/opt/homebrew/bin/node`, change the path in the plist (`which node`).

5. Make the tunnel. First check that studio.dwk.io serves nothing else. If it does, use another name, for example mail.studio.dwk.io, here and in `PUBLIC_URL`.

   ```sh
   cloudflared tunnel login
   cloudflared tunnel create icloud-mail
   cloudflared tunnel route dns icloud-mail studio.dwk.io
   ```

   Copy `deploy/cloudflared-config.yml` to `~/.cloudflared/config.yml`, fill in the tunnel ID, then:

   ```sh
   sudo cloudflared service install
   ```

6. Add the Cloudflare WAF rule in `deploy/waf-rule.txt`.

7. Add a passkey:

   ```sh
   npm run setup -- passkey
   ```

   Open https://studio.dwk.io/setup, type the code, and save the passkey.

8. In Claude, open Settings > Connectors > Add custom connector. Use `https://studio.dwk.io/mcp`. Approve with your passkey. Then set `send_draft` to "Needs approval".

## Sign Claude out

Any one of these works:

- `npm run setup -- revoke`, then restart the LaunchAgent.
- Delete the app-specific password at account.apple.com.
- Stop the tunnel: `sudo launchctl bootout system/com.cloudflare.cloudflared`.

## Logs

`~/Library/Logs/icloud-mail-mcp.log` has one JSON line for each event: the time, the event name, a status and a short code. It holds no mail text, addresses or secrets.

## Test

The tests use a [GreenMail](https://greenmail-mail-test.github.io/greenmail/) test server.

```sh
docker run -d --name greenmail --network host \
  -e GREENMAIL_OPTS="-Dgreenmail.setup.test.all -Dgreenmail.hostname=127.0.0.1 -Dgreenmail.auth.disabled=false -Dgreenmail.users=test:test@example.com,friend:friend@example.com,other:other@example.com -Dgreenmail.users.login=email" \
  greenmail/standalone:2.1.5
npm test
```

`test/passkey.test.js` uses a software authenticator in place of Touch ID. It needs no mail server.

## License

MIT. See [LICENSE](LICENSE).
