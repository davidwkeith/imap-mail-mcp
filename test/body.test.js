// Message body checks. No mail server needed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { simpleParser } from 'mailparser';
import { bodyText, looksLikeCss } from '../src/mail.js';

const STYLE = 'p{\n\tmargin:10px 0;\n\tpadding:0;\n}\ntable{\n\tborder-collapse:collapse;\n}\nh1,h2,h3{\n\tdisplay:block;\n\tmargin:0;\n}\n';

const mime = (text, html) => [
  'From: a@example.com', 'To: b@example.com', 'Subject: Test', 'MIME-Version: 1.0',
  'Content-Type: multipart/alternative; boundary="b"', '',
  '--b', 'Content-Type: text/plain; charset=utf-8', '', text,
  '--b', 'Content-Type: text/html; charset=utf-8', '', html,
  '--b--', '',
].join('\r\n');

const HTML = `<html><head><style>${STYLE}</style></head><body><p>Dear Customer,</p><p>Please call us.</p></body></html>`;

test('a plain-text part full of style rules is replaced by the HTML part', async () => {
  const parsed = await simpleParser(mime(`New Camera info\n\n${STYLE}\nDear Customer,\nPlease call us.`, HTML));
  const body = bodyText(parsed);
  assert.match(body, /Dear Customer,/);
  assert.doesNotMatch(body, /border-collapse|margin:10px/);
});

test('a normal plain-text part is kept as it is', async () => {
  const text = 'Hi,\n\nThe meeting is at 3 {room 2}.\nBring: notes; pens.\n';
  const parsed = await simpleParser(mime(text, '<p>Something else</p>'));
  assert.equal(bodyText(parsed).trim(), text.trim());
});

test('a message with only HTML is converted, without its style rules', async () => {
  const parsed = await simpleParser(['From: a@example.com', 'Subject: x', 'MIME-Version: 1.0',
    'Content-Type: text/html; charset=utf-8', '', HTML, ''].join('\r\n'));
  const body = bodyText(parsed);
  assert.match(body, /Dear Customer,/);
  assert.doesNotMatch(body, /margin/);
});

test('looksLikeCss needs several rules, so one brace pair in prose is not enough', () => {
  assert.equal(looksLikeCss('Use the form {name: value} when you write it.'), false);
  assert.equal(looksLikeCss(STYLE), true);
});
