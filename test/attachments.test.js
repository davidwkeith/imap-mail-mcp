// Draft attachment checks. No mail server needed: a stand-in IMAP client keeps the saved draft.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { simpleParser } from 'mailparser';
import { loadConfig } from '../src/config.js';
import { Mail, MailError, draftAttachments, MAX_ATTACHMENTS } from '../src/mail.js';

const b64 = (text) => Buffer.from(text).toString('base64');
const MB = 1024 * 1024;

function stubMail(env = {}) {
  const config = loadConfig({ MAIL_MCP_TEST_MODE: '1', MAIL_USER: 'me@example.com', ...env });
  const mail = new Mail(config, { log() {} });
  const saved = { signedIn: false };
  mail.withClient = async (fn) => {
    saved.signedIn = true;
    return fn({
      async append(box, raw, flags) {
        Object.assign(saved, { box, raw, flags });
        return { uid: 7 };
      },
    });
  };
  mail.specialMailbox = async () => 'Drafts';
  return { mail, saved };
}

test('draftAttachments decodes base64 and finds the content type from the file name', () => {
  const [pdf, txt] = draftAttachments([
    { filename: 'evidence.pdf', content: b64('%PDF-1.4') },
    { filename: 'notes.txt', contentType: 'Text/Plain', content: `${b64('a')}\n` },
  ], MB);
  assert.equal(pdf.contentType, 'application/pdf');
  assert.equal(pdf.content.toString(), '%PDF-1.4');
  assert.equal(txt.contentType, 'text/plain');
});

test('draftAttachments refuses bad input', () => {
  const bad = (list, re, max = MB) => assert.throws(() => draftAttachments(list, max), (e) => e instanceof MailError && re.test(e.message));
  bad([{ filename: 'a.pdf', content: 'not base64!' }], /not valid base64/);
  bad([{ filename: 'a.pdf', content: 'QUJD=' }], /not valid base64/);
  bad([{ filename: 'a.pdf', content: '' }], /not valid base64|empty/);
  bad([{ filename: '../etc/passwd', content: b64('x') }], /file name/);
  bad([{ filename: 'a\r\nb.pdf', content: b64('x') }], /file name/);
  bad([{ filename: '', content: b64('x') }], /file name/);
  bad([{ filename: 'a.pdf', contentType: 'pdf', content: b64('x') }], /content type/);
  bad([{ filename: 'a.bin', content: b64('x'.repeat(600)) }, { filename: 'b.bin', content: b64('y'.repeat(600)) }], /larger than/, 1000);
  bad(Array.from({ length: MAX_ATTACHMENTS + 1 }, (_, i) => ({ filename: `${i}.txt`, content: b64('x') })), /at most/);
});

test('draftAttachments passes no path or URL on to the message builder', () => {
  const [att] = draftAttachments([{ filename: 'a.txt', content: b64('x'), path: '/etc/passwd', href: 'https://example.com/' }], MB);
  assert.deepEqual(Object.keys(att).sort(), ['content', 'contentType', 'filename']);
});

test('createDraft saves the attachments in the draft and lists them in the result', async () => {
  const { mail, saved } = stubMail();
  const pdf = Buffer.from('%PDF-1.4\n%binary ÿ\u0000 data\n', 'latin1');
  const result = await mail.createDraft({
    to: ['bank@example.com'], bcc: ['me@example.com'], subject: 'Dispute', body: 'The statement is attached.',
    attachments: [{ filename: 'statement.pdf', contentType: 'application/pdf', content: pdf.toString('base64') }],
  });
  assert.deepEqual(result.attachments, [{ filename: 'statement.pdf', contentType: 'application/pdf', size: pdf.length }]);
  assert.equal(result.uid, 7);
  assert.deepEqual(saved.flags, ['\\Draft', '\\Seen']);
  const parsed = await simpleParser(saved.raw);
  assert.equal(parsed.text.trim(), 'The statement is attached.');
  assert.equal(parsed.attachments.length, 1);
  assert.equal(parsed.attachments[0].filename, 'statement.pdf');
  assert.equal(parsed.attachments[0].contentType, 'application/pdf');
  assert.ok(parsed.attachments[0].content.equals(pdf));
  // The Bcc stays in the saved draft, as before.
  assert.equal(parsed.bcc.value[0].address, 'me@example.com');
});

test('createDraft without attachments is a plain-text draft, as before', async () => {
  const { mail, saved } = stubMail();
  const result = await mail.createDraft({ to: ['a@example.com'], subject: 'Hi', body: 'Hello' });
  assert.deepEqual(result.attachments, []);
  const parsed = await simpleParser(saved.raw);
  assert.equal(parsed.attachments.length, 0);
  assert.match(saved.raw.toString(), /^Content-Type: text\/plain/m);
});

test('createDraft refuses too-large attachments before it signs in', async () => {
  const { mail, saved } = stubMail({ ATTACHMENT_MAX_BYTES: '100' });
  await assert.rejects(
    mail.createDraft({ to: ['a@example.com'], body: 'x', attachments: [{ filename: 'a.bin', content: b64('x'.repeat(200)) }] }),
    /larger than/,
  );
  assert.equal(saved.signedIn, false);
});
