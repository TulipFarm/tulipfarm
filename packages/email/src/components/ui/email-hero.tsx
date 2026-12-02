import type { ReactNode } from 'react';
import { Heading, Img, Section, Text } from 'react-email';
import { TemplateIfElse } from '../../template-markers.tsx';
import { useEmailAppUrl } from './email-shell.tsx';

export interface EmailHeroProps {
  eyebrow: string;
  title: string;
  description: ReactNode;
  children?: ReactNode;
}

export function EmailHero({ eyebrow, title, description, children }: EmailHeroProps) {
  const appUrl = useEmailAppUrl();
  const logoSrc = appUrl ? `${new URL(appUrl).origin}/apple-touch-icon.png` : undefined;

  return (
    <Section className="border-0 border-b border-solid border-border bg-card px-6 py-10 text-center sm:px-12 sm:py-12 dark:border-border-dark dark:bg-card-dark">
      <TemplateIfElse
        flag="has_app_url"
        when={Boolean(logoSrc)}
        then={
          logoSrc ? (
            <table
              align="center"
              border={0}
              cellPadding={0}
              cellSpacing={0}
              role="presentation"
              className="mx-auto mb-8"
            >
              <tbody>
                <tr>
                  <td style={{ paddingRight: '10px', verticalAlign: 'middle' }}>
                    <Img src={logoSrc} width="28" height="28" alt="" className="block rounded-md" />
                  </td>
                  <td style={{ verticalAlign: 'middle' }}>
                    <Text className="m-0 text-lg font-semibold leading-none tracking-tight text-foreground dark:text-foreground-dark">
                      tulipfarm<span className="text-primary-text dark:text-primary-text-dark">.</span>
                    </Text>
                  </td>
                </tr>
              </tbody>
            </table>
          ) : null
        }
        otherwise={
          <Text className="m-0 mb-8 text-lg font-semibold tracking-tight text-foreground dark:text-foreground-dark">
            tulipfarm<span className="text-primary-text dark:text-primary-text-dark">.</span>
          </Text>
        }
      />
      <Text className="m-0 mb-3 text-xs font-semibold uppercase tracking-widest text-primary-text dark:text-primary-text-dark">
        {eyebrow}
      </Text>
      <Heading
        as="h1"
        className="m-0 mb-4 text-3xl font-semibold tracking-tight text-foreground dark:text-foreground-dark"
      >
        {title}
      </Heading>
      <Text className="mx-auto m-0 max-w-[400px] text-base text-muted-foreground dark:text-muted-foreground-dark">
        {description}
      </Text>
      {children}
    </Section>
  );
}
