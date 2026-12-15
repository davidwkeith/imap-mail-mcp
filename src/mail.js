// One mail account over IMAP (read, organize, drafts) and SMTP (send a saved draft). The defaults are iCloud Mail's.
// Each call opens one IMAP connection and closes it at the end.
import { ImapFlow } from 'imapflow';
import nodemailer from 'nodemailer';
import MailComposer from 'nodemailer/lib/mail-composer';
import { detectMimeType } from 'nodemailer/lib/mime-funcs';
import { simpleParser } from 'mailparser';
import { convert as htmlToText } from 'html-to-text';
import { readAppPassword } from './secret.js';

export class MailError extends Error {}

const truncate = (text, bytes) => {
  const buf = Buffer.from(text || '', 'utf8');
  if (buf.length <= bytes) return { text: text || '', truncated: false };
  return { text: buf.subarray(0, bytes).toString('utf8').replace(/�$/, ''), truncated: true };
};

// Some senders build their plain-text part by removing the tags from their HTML, which leaves the
// <style> rules in it as text. Rules look like "selector{ property:value; }". Three or more of them
// in the first part of the text means the part is not real text.
const CSS_RULE = /[^{}\n]{1,200}\{\s*[-a-z]+\s*:[^{}]{1,500}\}/gi;
export const looksLikeCss = (text) => (text.slice(0, 16 * 1024).match(CSS_RULE) || []).length >= 3;

const htmlBody = (html) => htmlToText(html, {
  wordwrap: false,
  selectors: [{ selector: 'img', format: 'skip' }, { selector: 'a', options: { hideLinkHrefIfSameAsText: true } }],
});

// The text of a parsed message: the plain-text part, or the HTML part made into text when there is
// no plain-text part or the plain-text part is the sender's style rules.
export function bodyText(parsed) {
  const text = parsed.text && parsed.text.trim() ? parsed.text : '';
  if (parsed.html && (!text || looksLikeCss(text))) return htmlBody(parsed.html);
  return text;
}

// Draft attachments come from Claude as base64 text, because this server cannot read files on
// Claude's side. This checks them and turns them into the only fields that MailComposer gets:
// filename, contentType and a Buffer. It never passes a path or a URL, so MailComposer cannot be
// made to read a file on this computer or fetch a web page.
export const MAX_ATTACHMENTS = 10;
const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const BAD_FILENAME = /[\\/\u0000-\u001f\u007f]/;
const CONTENT_TYPE = /^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/i;

export function draftAttachments(list = [], maxBytes) {
  if (list.length > MAX_ATTACHMENTS) throw new MailError(`A draft can have at most ${MAX_ATTACHMENTS} attachments.`);
  let total = 0;
  return list.map(({ filename, contentType, content }, i) => {
    const name = String(filename || '').trim();
    if (!name || name.length > 255 || BAD_FILENAME.test(name)) {
      throw new MailError(`Attachment ${i} needs a file name without slashes or control characters, 255 characters at most.`);
    }
    if (contentType && !CONTENT_TYPE.test(contentType)) throw new MailError(`Attachment ${i} has a bad content type.`);
    const data = String(content || '').replace(/\s+/g, '');
    if (!BASE64.test(data)) throw new MailError(`Attachment ${i} (${name}) is not valid base64.`);
    const buf = Buffer.from(data, 'base64');
    if (!buf.length) throw new MailError(`Attachment ${i} (${name}) is empty.`);
    total += buf.length;
    if (total > maxBytes) {
      throw new MailError(`The attachments are larger than ${Math.round(maxBytes / 1024 / 1024 * 10) / 10} MB together.`);
    }
    return { filename: name, contentType: (contentType || detectMimeType(name)).toLowerCase(), content: buf };
  });
}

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

  async search({ mailbox = 'INBOX', text, from, to, subject, since, before, unseen, flagged, answered, larger, smaller, offset = 0, limit }) {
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
        if (flagged !== undefined) query.flagged = flagged;
        if (answered !== undefined) query.answered = answered;
        if (larger) query.larger = larger;
        if (smaller) query.smaller = smaller;
        if (!Object.keys(query).length) query.all = true;
        const uids = (await client.search(query, { uid: true })) || [];
        const pick = uids.sort((a, b) => b - a).slice(offset, offset + max);
        const results = [];
        if (pick.length) {
          for await (const msg of client.fetch(pick.join(','), { uid: true, envelope: true, flags: true, size: true }, { uid: true })) {
            results.push(this.summary(msg, mailbox));
          }
        }
        results.sort((a, b) => b.uid - a.uid);
        return { mailbox, total: uids.length, offset, returned: results.length, messages: results };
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
    return bodyText(parsed);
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

  async getHeaders({ mailbox = 'INBOX', uid }) {
    return this.withClient(async (client) => {
      const lock = await client.getMailboxLock(mailbox, { readOnly: true });
      try {
        const msg = await client.fetchOne(String(uid), { uid: true, headers: true }, { uid: true });
        if (!msg?.headers) throw new MailError(`No message with UID ${uid} in ${mailbox}.`);
        const headers = truncate(msg.headers.toString('utf8'), this.config.limits.bodyBytes);
        return { mailbox, uid, headers: headers.text, headersTruncated: headers.truncated };
      } finally {
        lock.release();
      }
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

  async createDraft({ to = [], cc = [], bcc = [], subject = '', body = '', replyTo, attachments = [] }) {
    const from = this.config.from;
    // Check the attachments before signing in, so that a bad one fails fast.
    const files = draftAttachments(attachments, this.config.limits.attachmentBytes);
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
      const node = new MailComposer({
        from, to, cc, bcc, subject: finalSubject, text: body, headers,
        attachments: files.map(({ filename, contentType, content }) => ({ filename, contentType, content })),
      }).compile();
      // Keep Bcc in the saved draft so that you can see it. send_draft removes it before sending.
      node.keepBcc = true;
      const withBcc = await node.build();
      const drafts = await this.specialMailbox(client, '\\Drafts', ['Drafts']);
      const res = await client.append(drafts, withBcc, ['\\Draft', '\\Seen']);
      return {
        mailbox: drafts, uid: res?.uid ?? null, subject: finalSubject, to, cc, bcc,
        attachments: files.map(({ filename, contentType, content }) => ({ filename, contentType, size: content.length })),
      };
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

  // --- Organize: these change mail in your account but reach no one else. ---

  // Opens the mailbox for writing and keeps only the UIDs that are in it.
  async withMessages(client, mailbox, uids, fn) {
    const lock = await client.getMailboxLock(mailbox);
    try {
      const unique = [...new Set(uids)].sort((a, b) => a - b);
      const found = (await client.search({ uid: unique.join(',') }, { uid: true })) || [];
      const have = new Set(found);
      const missing = unique.filter((u) => !have.has(u));
      const present = unique.filter((u) => have.has(u));
      if (!present.length) throw new MailError(`None of those UIDs are in ${mailbox}.`);
      return { ...(await fn(present.join(','), present)), missing };
    } finally {
      lock.release();
    }
  }

  async mailboxExists(client, path) {
    const boxes = await client.list();
    return boxes.find((b) => b.path === path);
  }

  async requireMailbox(client, path) {
    const box = await this.mailboxExists(client, path);
    if (!box || box.flags?.has('\\Noselect')) throw new MailError(`No mailbox named "${path}". Use list_mailboxes to see the names.`);
    return box;
  }

  async moveMessages({ mailbox = 'INBOX', uids, to }) {
    if (mailbox === to) throw new MailError('The messages are already in that mailbox.');
    return this.withClient(async (client) => {
      await this.requireMailbox(client, to);
      return this.withMessages(client, mailbox, uids, async (range, present) => {
        const res = await client.messageMove(range, to, { uid: true });
        if (!res) throw new MailError('The mail server did not move the messages.');
        return { from: mailbox, to, moved: present, newUids: uidMap(res) };
      });
    });
  }

  async copyMessages({ mailbox = 'INBOX', uids, to }) {
    return this.withClient(async (client) => {
      await this.requireMailbox(client, to);
      return this.withMessages(client, mailbox, uids, async (range, present) => {
        const res = await client.messageCopy(range, to, { uid: true });
        if (!res) throw new MailError('The mail server did not copy the messages.');
        return { from: mailbox, to, copied: present, newUids: uidMap(res) };
      });
    });
  }

  async setFlags({ mailbox = 'INBOX', uids, add = [], remove = [] }) {
    if (!add.length && !remove.length) throw new MailError('Give at least one flag to add or remove.');
    const clash = add.filter((f) => remove.includes(f));
    if (clash.length) throw new MailError(`A flag cannot be added and removed at once: ${clash.join(', ')}.`);
    return this.withClient(async (client) => this.withMessages(client, mailbox, uids, async (range, present) => {
      if (add.length) await client.messageFlagsAdd(range, add, { uid: true });
      if (remove.length) await client.messageFlagsRemove(range, remove, { uid: true });
      return { mailbox, changed: present, added: add, removed: remove };
    }));
  }

  // Moves messages to Trash. In Trash, or with permanent, it deletes them for good (UID EXPUNGE).
  async deleteMessages({ mailbox = 'INBOX', uids, permanent = false }) {
    return this.withClient(async (client) => {
      const trash = await this.specialMailbox(client, '\\Trash', ['Deleted Messages', 'Trash', 'Deleted Items', 'Deleted']);
      const forGood = permanent || mailbox === trash;
      return this.withMessages(client, mailbox, uids, async (range, present) => {
        if (forGood) {
          const ok = await client.messageDelete(range, { uid: true });
          if (!ok) throw new MailError('The mail server did not delete the messages.');
          return { mailbox, deleted: present, permanent: true };
        }
        const res = await client.messageMove(range, trash, { uid: true });
        if (!res) throw new MailError('The mail server did not move the messages to Trash.');
        return { mailbox, movedToTrash: present, trash, newUids: uidMap(res), permanent: false };
      });
    });
  }

  // Special mailboxes (Inbox, Drafts, Sent, Trash, Junk, Archive) cannot be renamed or deleted here.
  async protectedMailbox(client, path) {
    if (path.toUpperCase() === 'INBOX') return true;
    const box = await this.mailboxExists(client, path);
    return Boolean(box?.specialUse);
  }

  async createMailbox({ path }) {
    return this.withClient(async (client) => {
      if (await this.mailboxExists(client, path)) throw new MailError(`A mailbox named "${path}" already exists.`);
      const res = await client.mailboxCreate(path);
      return { created: res?.path || path };
    });
  }

  async renameMailbox({ path, newPath }) {
    return this.withClient(async (client) => {
      await this.requireMailbox(client, path);
      if (await this.protectedMailbox(client, path)) throw new MailError(`"${path}" is a special mailbox and cannot be renamed here.`);
      if (await this.mailboxExists(client, newPath)) throw new MailError(`A mailbox named "${newPath}" already exists.`);
      const res = await client.mailboxRename(path, newPath);
      return { renamed: path, to: res?.newPath || newPath };
    });
  }

  async deleteMailbox({ path }) {
    return this.withClient(async (client) => {
      await this.requireMailbox(client, path);
      if (await this.protectedMailbox(client, path)) throw new MailError(`"${path}" is a special mailbox and cannot be deleted here.`);
      const status = await client.status(path, { messages: true });
      if (status.messages > 0) {
        throw new MailError(`"${path}" still holds ${status.messages} messages. Move or delete them first.`);
      }
      await client.mailboxDelete(path);
      return { deleted: path };
    });
  }
}

const uidMap = (res) => (res?.uidMap ? Object.fromEntries([...res.uidMap.entries()]) : null);
