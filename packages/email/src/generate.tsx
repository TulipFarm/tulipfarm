import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ReactElement } from 'react';
import { render } from 'react-email';
import { TemplateCodegenProvider } from './template-markers.tsx';
import { CreditAlertEmail } from './templates/credit-alert-email.tsx';
import { InvitationEmail } from './templates/invitation-email.tsx';
import { MagicLinkEmail } from './templates/magic-link-email.tsx';
import { PasswordResetEmail } from './templates/password-reset-email.tsx';
import { TestEmail } from './templates/test-email.tsx';

const SENTINEL_ORIGIN = 'https://tf-app-host.invalid';
const SENTINEL_HOST = 'tf-app-host.invalid';
const SENTINEL_URL = `${SENTINEL_ORIGIN}/tf-url-path`;

interface TemplateSpec {
  name: string;
  element: ReactElement;
  replacements: Array<[string, string]>;
}

function applyReplacements(label: string, raw: string, replacements: Array<[string, string]>, isHtml: boolean): string {
  let out = isHtml ? raw.replaceAll('<!-- -->', '') : raw;
  out = out.replaceAll(/@@TF_IF:([a-z0-9_]+)@@/g, '[[#if $1]]');
  out = out.replaceAll(/@@TF_ENDIF:([a-z0-9_]+)@@/g, '[[/if $1]]');
  out = out.replaceAll(/@@TF_UNLESS:([a-z0-9_]+)@@/g, '[[#unless $1]]');
  out = out.replaceAll(/@@TF_ENDUNLESS:([a-z0-9_]+)@@/g, '[[/unless $1]]');

  for (const [needle, token] of replacements) {
    out = out.replaceAll(needle, token);
  }

  if (out.includes('__TF_') || out.includes('@@TF_') || out.includes(SENTINEL_HOST)) {
    const match = out.match(/[^\n]*(?:__TF_[^\s<"]*|@@TF_[^\s<"]*|tf-app-host\.invalid[^\s<"]*)[^\n]*/);
    throw new Error(`Unreplaced sentinel remained in ${label}: ${match?.[0] ?? 'unknown'}`);
  }
  return out;
}

const specs: TemplateSpec[] = [
  {
    name: 'magic-link',
    element: <MagicLinkEmail email="__TF_EMAIL__" url={SENTINEL_URL} expiresInMinutes={987654321} />,
    replacements: [
      ['__TF_EMAIL__', '[[email]]'],
      [SENTINEL_URL, '[[url]]'],
      [SENTINEL_ORIGIN, '[[app_origin]]'],
      [SENTINEL_HOST, '[[app_host]]'],
      ['987654321', '[[expires_in_minutes]]'],
    ],
  },
  {
    name: 'password-reset',
    element: <PasswordResetEmail email="__TF_EMAIL__" url={SENTINEL_URL} expiresInMinutes={987654321} />,
    replacements: [
      ['__TF_EMAIL__', '[[email]]'],
      [SENTINEL_URL, '[[url]]'],
      [SENTINEL_ORIGIN, '[[app_origin]]'],
      [SENTINEL_HOST, '[[app_host]]'],
      ['987654321', '[[expires_in_minutes]]'],
    ],
  },
  {
    name: 'invitation',
    element: (
      <InvitationEmail
        url={SENTINEL_URL}
        email="__TF_EMAIL__"
        workspaceName="__TF_WORKSPACE_NAME__"
        expiresAt="2099-01-02T03:04:05.000Z"
      />
    ),
    replacements: [
      ['Join __TF_WORKSPACE_NAME__', '[[title]]'],
      ['JOIN __TF_WORKSPACE_NAME__', '[[title_upper]]'],
      [
        'Sign in with __TF_EMAIL__ to join this workspace. Only this verified email can use the link once.',
        '[[description]]',
      ],
      ['Fri, 02 Jan 2099 03:04:05 GMT', '[[expires_at]]'],
      [SENTINEL_URL, '[[url]]'],
      [SENTINEL_ORIGIN, '[[app_origin]]'],
      [SENTINEL_HOST, '[[app_host]]'],
    ],
  },
  {
    name: 'test',
    element: <TestEmail sentAt="__TF_SENT_AT__" appUrl={SENTINEL_ORIGIN} />,
    replacements: [
      ['__TF_SENT_AT__', '[[sent_at]]'],
      [SENTINEL_ORIGIN, '[[app_origin]]'],
      [SENTINEL_HOST, '[[app_host]]'],
    ],
  },
  {
    name: 'credit-alert',
    element: (
      <CreditAlertEmail
        level="grace"
        workspaceName="__TF_WORKSPACE_NAME__"
        available={-111111}
        granted={222222}
        grace={555555}
        url={SENTINEL_URL}
        supportEmail="__TF_SUPPORT_EMAIL__"
      />
    ),
    replacements: [
      ['__TF_WORKSPACE_NAME__ is out of credits and running on grace', '[[preheader]]'],
      ['Running on grace credits', '[[eyebrow]]'],
      ['__TF_WORKSPACE_NAME__ is out of credits', '[[title]]'],
      ['__TF_WORKSPACE_NAME__ IS OUT OF CREDITS', '[[title_upper]]'],
      [
        'Work continues on grace credits for now. When they run out, model calls, agent runs and sandboxes pause until you add credits.',
        '[[description]]',
      ],
      ['mailto:__TF_SUPPORT_EMAIL__?subject=Add%20credits%3A%20__TF_WORKSPACE_NAME__', '[[action_href]]'],
      ['__TF_SUPPORT_EMAIL__?subject=Add%20credits%3A%20__TF_WORKSPACE_NAME__', '[[action_href_plain]]'],
      ['Contact us to add credits', '[[action_label]]'],
      ['-111,111 credits', '[[available_credits]]'],
      ['222,222 credits', '[[granted_credits]]'],
      ['444,444', '[[grace_left]]'],
      ['555,555 credits', '[[grace_credits]]'],
      ['__TF_SUPPORT_EMAIL__', '[[support_email]]'],
      ['__TF_WORKSPACE_NAME__', '[[workspace_name]]'],
      [SENTINEL_URL, '[[url]]'],
      [SENTINEL_ORIGIN, '[[app_origin]]'],
      [SENTINEL_HOST, '[[app_host]]'],
    ],
  },
];

export async function renderTemplateArtifacts(): Promise<Map<string, string>> {
  const files = new Map<string, string>();
  for (const spec of specs) {
    const wrapped = <TemplateCodegenProvider>{spec.element}</TemplateCodegenProvider>;
    const [rawHtml, rawText] = await Promise.all([render(wrapped), render(wrapped, { plainText: true })]);
    files.set(`${spec.name}.html`, applyReplacements(`${spec.name}.html`, rawHtml, spec.replacements, true));
    files.set(`${spec.name}.txt`, applyReplacements(`${spec.name}.txt`, rawText, spec.replacements, false));
  }
  return files;
}

const repoRoot = path.resolve(fileURLToPath(new URL('../../..', import.meta.url)));
const outputDir = path.join(repoRoot, 'crates', 'tulipfarm-email', 'templates');

async function main() {
  const checkOnly = process.argv.includes('--check');
  const artifacts = await renderTemplateArtifacts();

  if (checkOnly) {
    const stale: string[] = [];
    for (const [filename, expected] of artifacts) {
      const target = path.join(outputDir, filename);
      const actual = await readFile(target, 'utf8').catch(() => undefined);
      if (actual !== expected) stale.push(filename);
    }
    if (stale.length > 0) {
      console.error(
        `Email templates are out of date (${stale.join(', ')}). Run: pnpm --filter @tulipfarm/email generate`,
      );
      process.exitCode = 1;
    }
    return;
  }

  await mkdir(outputDir, { recursive: true });
  for (const [filename, content] of artifacts) {
    await writeFile(path.join(outputDir, filename), content, 'utf8');
  }
  console.log(`Generated ${artifacts.size} email template files in ${path.relative(repoRoot, outputDir)}`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
