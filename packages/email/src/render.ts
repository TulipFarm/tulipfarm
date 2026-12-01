import { parseArgs } from 'node:util';
import { writeFile } from 'node:fs/promises';
import { renderEmail, type EmailMessage } from './emails.tsx';

const { values } = parseArgs({
  options: {
    html: { type: 'string' },
    text: { type: 'string' },
    template: { type: 'string', default: 'test' },
    email: { type: 'string', default: 'example@example.com' },
    url: { type: 'string', default: 'http://localhost:5173/verify-email?token=example' },
    level: { type: 'string', default: 'low' },
  },
});

if (!values.html && !values.text) {
  throw new Error(
    'Usage: render --html <path> [--text <path>] [--template test|magic-link|password-reset|invitation|credit-alert] [--level low|grace|stopped] [--url <link>]',
  );
}

let message: EmailMessage;
if (values.template === 'magic-link') {
  message = {
    template: 'magic-link',
    props: { email: values.email, url: values.url, expiresInMinutes: 15 },
  };
} else if (values.template === 'password-reset') {
  message = {
    template: 'password-reset',
    props: { email: values.email, url: values.url, expiresInMinutes: 60 },
  };
} else if (values.template === 'invitation') {
  message = { template: 'invitation', props: { url: values.url, email: values.email, workspaceName: 'Acme' } };
} else if (values.template === 'credit-alert') {
  const level = values.level;
  if (level !== 'low' && level !== 'grace' && level !== 'stopped') throw new Error(`Unknown level: ${level}`);
  const available = { low: 420, grace: -180, stopped: -1000 }[level];
  message = {
    template: 'credit-alert',
    props: { level, workspaceName: 'Acme', available, granted: 5000, grace: 1000, url: values.url },
  };
} else if (values.template === 'test') {
  message = { template: 'test', props: { sentAt: new Date().toUTCString(), appUrl: new URL(values.url).origin } };
} else {
  throw new Error(`Unknown template: ${values.template}`);
}

const rendered = await renderEmail(message);
if (values.html) await writeFile(values.html, rendered.html);
if (values.text) await writeFile(values.text, rendered.text);
