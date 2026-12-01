import { EmailButton } from '../components/ui/email-button.tsx';
import { EmailHero } from '../components/ui/email-hero.tsx';
import { EmailLinkFallback } from '../components/ui/email-link-fallback.tsx';
import { EmailSection } from '../components/ui/email-section.tsx';
import { EmailShell } from '../components/ui/email-shell.tsx';
import { EmailStrong, EmailText } from '../components/ui/email-text.tsx';
import { TemplateIf, TemplateIfElse } from '../template-markers.tsx';

export type CreditAlertLevel = 'low' | 'grace' | 'stopped';

export interface CreditAlertEmailProps {
  level: CreditAlertLevel;
  workspaceName: string;
  available: number;
  granted: number | null;
  grace: number | null;
  url: string;
  supportEmail?: string | null;
}

const amount = (value: number) => value.toLocaleString('en-US', { maximumFractionDigits: 2 });
const credits = (value: number) => `${amount(value)} ${value === 1 ? 'credit' : 'credits'}`;

export function creditAlertSubject({ level, workspaceName }: Pick<CreditAlertEmailProps, 'level' | 'workspaceName'>) {
  if (level === 'low') return `${workspaceName} has used 90% of its credits`;
  if (level === 'grace') return `${workspaceName} is out of credits and running on grace`;
  return `Work is paused in ${workspaceName}: out of credits`;
}

export function CreditAlertEmail({
  level,
  workspaceName,
  available,
  granted,
  grace,
  url,
  supportEmail,
}: CreditAlertEmailProps) {
  const add = supportEmail ? 'Contact us to add credits' : 'Add credits';
  const action = supportEmail
    ? `mailto:${supportEmail}?subject=${encodeURIComponent(`Add credits: ${workspaceName}`)}`
    : url;
  const graceLeft = grace === null ? 0 : Math.max(0, Math.min(grace, available + grace));
  const stops = 'model calls, agent runs and sandboxes';
  const hero =
    level === 'low'
      ? {
          eyebrow: 'Credits running low',
          title: `${credits(available)} left`,
          description: `${workspaceName} has used 90% of its credits. Add credits so ${stops} keep running.`,
        }
      : level === 'grace'
        ? {
            eyebrow: 'Running on grace credits',
            title: `${workspaceName} is out of credits`,
            description: `Work continues on grace credits for now. When they run out, ${stops} pause until you add credits.`,
          }
        : {
            eyebrow: 'Work paused',
            title: `${workspaceName} is out of credits`,
            description: 'Model calls, agent runs and sandboxes are paused until you add credits.',
          };
  return (
    <EmailShell preview={creditAlertSubject({ level, workspaceName })} appUrl={new URL(url).origin}>
      <EmailHero eyebrow={hero.eyebrow} title={hero.title} description={hero.description}>
        <EmailButton href={action}>{add}</EmailButton>
      </EmailHero>
      <EmailSection>
        <EmailText>
          Balance: <EmailStrong>{credits(available)}</EmailStrong>
          <TemplateIf flag="has_granted" when={granted !== null}>
            {granted !== null ? <> of {credits(granted)} granted so far</> : null}
          </TemplateIf>
          .
        </EmailText>
        <TemplateIf flag="has_grace" when={grace !== null}>
          {grace !== null ? (
            <EmailText>
              Grace credits: <EmailStrong>{amount(graceLeft)}</EmailStrong> of {credits(grace)} left. Work stops when
              they run out.
            </EmailText>
          ) : null}
        </TemplateIf>
        <TemplateIf flag="not_low" when={level !== 'low'}>
          <EmailText>Storage is still charged each day, so the balance can keep falling.</EmailText>
        </TemplateIf>
        <TemplateIfElse
          flag="has_support_email"
          when={Boolean(supportEmail)}
          then={
            <>
              <EmailText>
                To add credits, email <EmailStrong>{supportEmail}</EmailStrong>. See usage in Settings → Usage.
              </EmailText>
              <EmailLinkFallback label="Usage:" href={url} />
            </>
          }
          otherwise={
            <>
              <EmailText>See usage and add credits in Settings → Usage.</EmailText>
              <EmailLinkFallback label="Button not working? Paste this link into your browser:" href={url} />
            </>
          }
        />
        <EmailText variant="muted">
          You get this email because you are an admin of {workspaceName}. We send it once each time the balance crosses
          this level.
        </EmailText>
      </EmailSection>
    </EmailShell>
  );
}

CreditAlertEmail.PreviewProps = {
  level: 'low',
  workspaceName: 'Acme Operations',
  available: 120,
  granted: 1200,
  grace: 200,
  url: 'https://app.tulipfarm.ai/acme/settings/usage',
  supportEmail: null,
} satisfies CreditAlertEmailProps;

export default CreditAlertEmail;
