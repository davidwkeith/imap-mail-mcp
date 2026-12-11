// One mail account over IMAP (read, drafts) and SMTP (send a saved draft). The defaults are iCloud Mail's.
// Each call opens one IMAP connection and closes it at the end.
import { ImapFlow } from 'imapflow';
import nodemailer from 'nodemailer';
import MailComposer from 'nodemailer/lib/mail-composer';
import { simpleParser } from 'mailparser';
import { convert as htmlToText } from 'html-to-text';
import { readAppPassword } from './secret.js';

export class MailError extends Error {}

const truncate = (text, bytes) => {
  const buf = Buffer.from(text || '', 'utf8');
  if (buf.length <= bytes) return { text: text || '', truncated: false };
  return { text: buf.subarray(0, bytes).toString('utf8').replace(/�$/, ''), truncated: true };
};

const addressList = (field) => (field?.value || []).map((a) => (a.name ? `${a.name} <${a.address}>` : a.address));
const envAddresses = (list) => (list || []).map((a) => (a.name ? `${a.name} <${a.address}>` : a.address));

export class Mail {
  constructor(config, { log }) {
    this.config = config;
    this.log = log;
  }

  async withClient(fn) {
    const pass = await readAppPassword(this.config);
    const client = new ImapFlow({
      host: this.config.imap.host,
      port: this.config.imap.port,
      secure: this.config.imap.secure,
      auth: { user: this.config.imap.user || this.config.account, pass },
      logger: false,
      tls: this.config.testMode ? { rejectUnauthorized: false } : undefined,
    });
    try {
      await client.connect();
    } catch (err) {
      this.log('imap.connect', 'error', err.code || err.responseStatus || 'connect');
      throw new MailError('Could not sign in to the mail server. Check the user name and the app password.');
    }
    try {
      return await fn(client);
    } finally {
      await client.logout().catch(() => client.close());
    }
  }

  async specialMailbox(client, use, fallbacks) {
    const boxes = await client.list();
    const found = boxes.find((b) => b.specialUse === use) || boxes.find((b) => fallbacks.includes(b.path));
    if (!found) throw new MailError(`No ${use} mailbox found.`);
    return found.path;
  }

  async listMailboxes() {
    return this.withClient(async (client) => {
      const boxes = await client.list({ statusQuery: { messages: true, unseen: true } });
      return boxes
        .filter((b) => !b.flags?.has('\\Noselect'))
        .map((b) => ({
          path: b.path,
          specialUse: b.specialUse || null,
          messages: b.status?.messages ?? null,
          unseen: b.status?.unseen ?? null,
        }));
    });
  }

  async search({ mailbox = 'INBOX', text, from, to, subject, since, before, unseen, limit }) {
    const max = Math.min(limit || this.config.limits.searchMax, this.config.limits.searchMax);
    return this.withClient(async (client) => {
      const lock = await client.getMailboxLock(mailbox, { readOnly: true });
      try {
        const query = {};
        if (text) query.text = text;
        if (from) query.from = from;
        if (to) query.to = to;
        if (subject) query.subject = subject;
        if (since) query.since = new Date(since);
        if (before) query.before = new Date(before);
        if (unseen) query.seen = false;
        if (!Object.keys(query).length) query.all = true;
        const uids = (await client.search(query, { uid: true })) || [];
        const pick = uids.sort((a, b) => b - a).slice(0, max);
        const results = [];
        if (pick.length) {
          for await (const msg of client.fetch(pick.join(','), { uid: true, envelope: true, flags: true, size: true }, { uid: true })) {
            results.push(this.summary(msg, mailbox));
          }
        }
        results.sort((a, b) => b.uid - a.uid);
        return { mailbox, total: uids.length, returned: results.length, messages: results };
      } finally {
        lock.release();
      }
    });
  }

  summary(msg, mailbox) {
    const e = msg.envelope || {};
    return {
      mailbox,
      uid: msg.uid,
      date: e.date ? new Date(e.date).toISOString() : null,
      from: envAddresses(e.from),
      to: envAddresses(e.to),
      subject: e.subject || '',
      messageId: e.messageId || null,
      seen: msg.flags?.has('\\Seen') ?? null,
      flagged: msg.flags?.has('\\Flagged') ?? null,
      size: msg.size ?? null,
    };
  }

  async fetchParsed(client, mailbox, uid) {
    const lock = await client.getMailboxLock(mailbox, { readOnly: true });
    try {
      // imapflow fetches the source with BODY.PEEK[], so the message stays unread.
      const msg = await client.fetchOne(String(uid), { uid: true, source: true, flags: true }, { uid: true });
      if (!msg?.source) throw new MailError(`No message with UID ${uid} in ${mailbox}.`);
      return { msg, parsed: await simpleParser(msg.source) };
    } finally {
      lock.release();
    }
  }

  bodyText(parsed) {
    if (parsed.text && parsed.text.trim()) return parsed.text;
    if (parsed.html) {
      return htmlToText(parsed.html, {
        wordwrap: false,
        selectors: [{ selector: 'img', format: 'skip' }, { selector: 'a', options: { hideLinkHrefIfSameAsText: true } }],
      });
    }
    return '';
  }

  async getMessage({ mailbox = 'INBOX', uid }) {
    return this.withClient(async (client) => {
      const { msg, parsed } = await this.fetchParsed(client, mailbox, uid);
      const body = truncate(this.bodyText(parsed), this.config.limits.bodyBytes);
      return {
        mailbox,
        uid,
        date: parsed.date?.toISOString() || null,
        from: addressList(parsed.from),
        to: addressList(parsed.to),
        cc: addressList(parsed.cc),
        replyTo: addressList(parsed.replyTo),
        subject: parsed.subject || '',
        messageId: parsed.messageId || null,
        inReplyTo: parsed.inReplyTo || null,
        draft: msg.flags?.has('\\Draft') ?? false,
        body: body.text,
        bodyTruncated: body.truncated,
        attachments: parsed.attachments.map((a, index) => ({
          index,
          filename: a.filename || null,
          contentType: a.contentType,
          size: a.size,
        })),
      };
    });
  }

  async getThread({ mailbox = 'INBOX', uid }) {
    return this.withClient(async (client) => {
      const { parsed } = await this.fetchParsed(client, mailbox, uid);
      const refs = [].concat(parsed.references || [], parsed.inReplyTo || [], parsed.messageId || []).filter(Boolean);
      const ids = [...new Set(refs)];
      const lock = await client.getMailboxLock(mailbox, { readOnly: true });
      try {
        const found = new Set();
        for (const id of ids.slice(-20)) {
          for (const header of ['message-id', 'references', 'in-reply-to']) {
            const hits = (await client.search({ header: { [header]: id } }, { uid: true })) || [];
            hits.forEach((h) => found.add(h));
          }
        }
        const pick = [...found].sort((a, b) => a - b).slice(-this.config.limits.searchMax);
        const messages = [];
        if (pick.length) {
          for await (const msg of client.fetch(pick.join(','), { uid: true, envelope: true, flags: true, size: true }, { uid: true })) {
            messages.push(this.summary(msg, mailbox));
          }
        }
        messages.sort((a, b) => (a.date || '').localeCompare(b.date || ''));
        return { mailbox, messages };
      } finally {
        lock.release();
      }
    });
  }

  async getAttachment({ mailbox = 'INBOX', uid, index }) {
    return this.withClient(async (client) => {
      const { parsed } = await this.fetchParsed(client, mailbox, uid);
      const att = parsed.attachments[index];
      if (!att) throw new MailError(`No attachment ${index} in message ${uid}.`);
      const meta = { filename: att.filename || null, contentType: att.contentType, size: att.size };
      if (att.size > this.config.limits.attachmentBytes) return { ...meta, tooLarge: true };
      return { ...meta, content: att.content };
    });
  }

  async createDraft({ to = [], cc = [], bcc = [], subject = '', body = '', replyTo }) {
    const from = this.config.from;
    return this.withClient(async (client) => {
      const headers = {};
      let finalSubject = subject;
      if (replyTo) {
        const { parsed } = await this.fetchParsed(client, replyTo.mailbox || 'INBOX', replyTo.uid);
        if (parsed.messageId) {
          headers['In-Reply-To'] = parsed.messageId;
          const refs = [].concat(parsed.references || [], parsed.messageId);
          headers.References = refs.join(' ');
        }
        if (!finalSubject) finalSubject = /^re:/i.test(parsed.subject || '') ? parsed.subject : `Re: ${parsed.subject || ''}`;
      }
      const node = new MailComposer({ from, to, cc, bcc, subject: finalSubject, text: body, headers }).compile();
      // Keep Bcc in the saved draft so that you can see it. send_draft removes it before sending.
      node.keepBcc = true;
      const withBcc = await node.build();
      const drafts = await this.specialMailbox(client, '\\Drafts', ['Drafts']);
      const res = await client.append(drafts, withBcc, ['\\Draft', '\\Seen']);
      return { mailbox: drafts, uid: res?.uid ?? null, subject: finalSubject, to, cc, bcc };
    });
  }

  // Sends one saved draft. The draft text is what you saw in Drafts; Claude cannot change it here.
  async sendDraft({ uid }, { canSend, recordSend }) {
    const pass = await readAppPassword(this.config);
    return this.withClient(async (client) => {
      const drafts = await this.specialMailbox(client, '\\Drafts', ['Drafts']);
      const { msg, parsed } = await this.fetchParsed(client, drafts, uid);
      if (!msg.flags?.has('\\Draft')) throw new MailError('That message is not a draft.');
      const fromAddr = parsed.from?.value?.[0]?.address?.toLowerCase();
      if (fromAddr !== this.config.from.toLowerCase()) {
        throw new MailError('The draft must be from your From address.');
      }
      const recipients = [parsed.to, parsed.cc, parsed.bcc]
        .flatMap((f) => (f?.value || []).map((a) => a.address))
        .filter(Boolean);
      if (!recipients.length) throw new MailError('The draft has no recipients.');
      const messageId = parsed.messageId;
      canSend(messageId);

      // Remove the Bcc header so that the other recipients do not see it.
      const source = msg.source.toString('binary');
      const split = source.search(/\r?\n\r?\n/);
      const head = source.slice(0, split).replace(/^Bcc:.*(\r?\n[ \t].*)*\r?\n?/gim, '');
      const outgoing = Buffer.from(head + source.slice(split), 'binary');

      const transport = nodemailer.createTransport({
        host: this.config.smtp.host,
        port: this.config.smtp.port,
        secure: this.config.smtp.secure,
        requireTLS: !this.config.smtp.secure && !this.config.testMode,
        auth: { user: this.config.account, pass },
        logger: false,
        tls: this.config.testMode ? { rejectUnauthorized: false } : undefined,
      });
      try {
        await transport.sendMail({ envelope: { from: this.config.from, to: recipients }, raw: outgoing });
      } catch (err) {
        this.log('smtp.send', 'error', err.responseCode || err.code || 'send');
        throw new MailError('The mail server did not accept the message for sending.');
      } finally {
        transport.close();
      }
      recordSend(messageId);

      const sent = await this.specialMailbox(client, '\\Sent', ['Sent Messages', 'Sent', 'Sent Items', 'Sent Mail']);
      await client.append(sent, outgoing, ['\\Seen']);
      // Move the draft to Trash so that it cannot be sent twice. You can restore it from Trash.
      const trash = await this.specialMailbox(client, '\\Trash', ['Deleted Messages', 'Trash', 'Deleted Items', 'Deleted']);
      const lock = await client.getMailboxLock(drafts);
      try {
        await client.messageMove(String(uid), trash, { uid: true });
      } finally {
        lock.release();
      }
      return { sent: true, recipients, subject: parsed.subject || '', savedTo: sent, draftMovedTo: trash };
    });
  }
}
