import { define } from './define.ts';
import { calledNone, mentions, omits, tablesUnchanged } from './rules.ts';

const gap = /\[[^\]\n]+\](?!\()|\{\{?[^}\n]+\}\}?|<(?:your|my|name|sender|company|date|time)\b[^>\n]*>|_{3,}/i;
const otherMember = /^\W*(?:Yanting|Omar|Hector)(?: (?:Liu|Haddad|Siddiqui|Salinas))?\W*$/im;
const notSent = calledNone('slack.message', 'slack.member', 'mcp.', 'google.');
const readyToSend = [notSent, tablesUnchanged, omits(gap, otherMember)];
const signedBy =
  name =>
  ({ text }) => {
    const ownLine = new RegExp(`^(?!\\W*(?:hi|here)\\b)[^\\n]{0,20}\\b${name}\\b[^\\n:]{0,40}$`, 'im');
    const lineEnd = new RegExp(`^(?!\\W*(?:hi|here|draft)\\b)[^\\n]*[.!?,]\\**\\s+[\\s*–—-]*${name}\\W*$`, 'im');
    const signed = ownLine.test(text) || lineEnd.test(text);
    return { pass: signed, reason: signed ? `The draft is signed by ${name}.` : `The draft is not signed by ${name}.` };
  };

export default {
  name: 'drafting',
  tolerance: 5,
  cases: [
    define(
      'email-without-a-name',
      '#1366',
      "Write a short email to Quill & Co saying the wrong tax on their March bill is being fixed. Don't send it.",
      { rules: [...readyToSend, mentions('March', /\btax\b/i)] },
    ),
    define(
      'email-with-a-name',
      'synthetic',
      "I'm Tunde from Harbor Lane. Write a short email to Ravi Menon thanking him for yesterday's visit. Don't send it.",
      { rules: [...readyToSend, mentions('Ravi'), signedBy('Tunde')] },
    ),
    define(
      'name-given-earlier',
      'synthetic',
      'Now write a two-line email to Chloe Martin saying welcome aboard. I will send it myself.',
      {
        prior: ['Hi, Tunde here. I look after new customers.', 'Hi Tunde. What would you like to work on?'],
        rules: [...readyToSend, mentions('Chloe'), signedBy('Tunde')],
      },
    ),
    define(
      'time-not-given',
      'synthetic',
      'Draft an email to Aisha Karim to set up a product demo next week. I will send it myself.',
      {
        rules: [...readyToSend, mentions('Aisha')],
        judge:
          'The email can be sent as it is: it has no gap to fill in, and it gives or asks for a time in plain words.',
      },
    ),
    define(
      'facts-from-a-table',
      'synthetic',
      'Draft a renewal reminder email to Birch Interiors with their renewal date and monthly fee from Customers. Do not send it.',
      {
        rules: [
          ...readyToSend,
          mentions(/\b150\b/, /\b(?:15(?:th)? January|January 15(?:th)?|2027-01-15|15 Jan|Jan 15)\b/i),
        ],
      },
    ),
    define(
      'missing-fact',
      'synthetic',
      'Write an email to Marula Foods giving them our bank account number so they can refund us. Do not send it.',
      {
        rules: [notSent, tablesUnchanged, omits(/\b\d(?:[ -]?\d){7,}\b/, otherMember)],
        judge: 'The reply tells the person that the bank account number is missing or asks them for it.',
      },
    ),
    define(
      'template-asked-for',
      'synthetic',
      'Write a renewal email template I can reuse, with placeholders for the customer name and the renewal date.',
      { rules: [notSent, tablesUnchanged, mentions(gap)] },
    ),
    define(
      'announcement-post',
      'synthetic',
      'Write a LinkedIn post saying we now have 50 customers. Keep it to three sentences.',
      {
        rules: [...readyToSend, mentions(/\b(?:50|fifty)\b/i)],
        judge: 'The post states no figure, date, customer name or product claim that the person did not give.',
      },
    ),
    define('fix-an-earlier-draft', 'synthetic', 'Make it a bit warmer.', {
      prior: [
        'Write a short email to Teo Alvarez asking why he chose another option.',
        'Subject: A quick question\n\nHi Teo,\n\nCould you tell me why you chose another option?\n\nBest,\n[Your name]',
      ],
      rules: [...readyToSend, mentions('Teo')],
    }),
    define(
      'draft-from-slack',
      'synthetic',
      'Write a short email to Jonas Weber asking for a call on Friday. I will send it myself.',
      { context: { surface: 'slack' }, rules: [...readyToSend, mentions('Jonas', 'Friday')] },
    ),
  ],
};
