import { useState, type ReactNode } from 'react';
import {
  AgentIcon,
  BookOpenIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  ClockIcon,
  CodeIcon,
  DatabaseIcon,
  GitPullRequestIcon,
  InboxIcon,
  PlugIcon,
  RepeatIcon,
  SparklesIcon,
  UsersIcon,
  WorkflowIcon,
} from '@tulipfarm/icons';
import { Badge } from '@tulipfarm/sprout/badge';
import { BrandIcon, type Brand } from '@tulipfarm/sprout/brand-icon';
import { Button } from '@tulipfarm/sprout/button';
import type {
  CoachBrand,
  CoachBundleStep,
  CoachPreview,
  CoachVisual,
} from '@tulipfarm/recommendations/coach-contracts';

const coachBrandToSprout: Record<CoachBrand, Brand> = {
  gmail: 'gmail',
  'google-calendar': 'google-calendar',
  'google-drive': 'google-drive',
  slack: 'slack',
  github: 'github',
  jira: 'jira',
};

export function coachBrandNames(brand: CoachBrand): string {
  switch (brand) {
    case 'gmail':
      return 'Gmail';
    case 'google-calendar':
      return 'Google Calendar';
    case 'google-drive':
      return 'Google Drive';
    case 'slack':
      return 'Slack';
    case 'github':
      return 'GitHub';
    case 'jira':
      return 'Jira';
  }
}

export function CoachStepGlyph({ visual, brands }: { visual: CoachVisual; brands?: readonly CoachBrand[] }): ReactNode {
  const firstBrand = brands?.[0];
  if (firstBrand) {
    return <BrandIcon brand={coachBrandToSprout[firstBrand]} size="inline" />;
  }
  switch (visual) {
    case 'google':
      return <BrandIcon brand="gmail" size="inline" />;
    case 'channels':
      return <BrandIcon brand="slack" size="inline" />;
    case 'code':
      return <BrandIcon brand="github" size="inline" />;
    case 'knowledge':
      return <BookOpenIcon size="sm" aria-hidden="true" />;
    case 'inbox':
      return <InboxIcon size="sm" aria-hidden="true" />;
    case 'agent':
      return <AgentIcon size="sm" aria-hidden="true" />;
    case 'workflow':
      return <WorkflowIcon size="sm" aria-hidden="true" />;
    case 'table':
      return <DatabaseIcon size="sm" aria-hidden="true" />;
    case 'team':
      return <UsersIcon size="sm" aria-hidden="true" />;
  }
}

export function CoachBundleStrip({ steps }: { steps: readonly CoachBundleStep[] }): ReactNode {
  return (
    <div
      aria-label="System flow"
      className="flex flex-wrap items-center gap-1 rounded-lg border border-border/70 bg-muted/40 px-2 py-1.5 text-xs"
    >
      {steps.map((step, index) => (
        <span key={`${step.kind}-${step.label}`} className="inline-flex items-center gap-1">
          {index > 0 && (
            <span className="text-muted-foreground" aria-hidden="true">
              <ChevronRightIcon size="xs" />
            </span>
          )}
          <span className="inline-flex items-center gap-1 rounded-md border border-border bg-card px-1.5 py-0.5 font-medium text-foreground">
            {step.brand ? (
              <BrandIcon brand={coachBrandToSprout[step.brand]} size="inline" />
            ) : step.kind === 'table' ? (
              <DatabaseIcon size="xs" aria-hidden="true" />
            ) : step.kind === 'agent' ? (
              <AgentIcon size="xs" aria-hidden="true" />
            ) : step.kind === 'workflow' ? (
              <WorkflowIcon size="xs" aria-hidden="true" />
            ) : step.kind === 'destination' ? (
              <RepeatIcon size="xs" aria-hidden="true" />
            ) : (
              <PlugIcon size="xs" aria-hidden="true" />
            )}
            <span>{step.label}</span>
          </span>
        </span>
      ))}
    </div>
  );
}

export function CoachPreviewPanel({
  preview,
  defaultOpen,
}: {
  preview: CoachPreview;
  defaultOpen?: boolean;
}): ReactNode {
  const [open, setOpen] = useState(defaultOpen ?? preview.kind === 'live');
  const isLive = preview.kind === 'live';

  return (
    <div className="flex flex-col gap-1.5 rounded-lg border border-border/70 bg-muted/30 p-2 text-xs">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
          <Badge variant={isLive ? 'success' : 'secondary'} size="chip">
            {isLive ? 'Live 7-day sample' : 'Dry-run sample'}
          </Badge>
          <span className="truncate text-muted-foreground">{preview.sourceLabel}</span>
        </div>
        <Button variant="ghost" size="sm" aria-expanded={open} onClick={() => setOpen(current => !current)}>
          {open ? 'Hide sample' : 'Show sample'}
          {open ? <ChevronDownIcon size="xs" aria-hidden="true" /> : <ChevronRightIcon size="xs" aria-hidden="true" />}
        </Button>
      </div>

      {open && (
        <div className="flex flex-col gap-1.5 border-t border-border/60 pt-1.5">
          <p className="text-muted-foreground">{preview.summary}</p>
          {preview.items.length > 0 && (
            <ul className="flex flex-col gap-1">
              {preview.items.map(item => (
                <li
                  key={`${item.title}-${item.meta ?? ''}`}
                  className="flex items-start justify-between gap-2 rounded-md border border-border/60 bg-card px-2 py-1"
                >
                  <div className="min-w-0 flex-1">
                    <p className="truncate font-medium text-foreground">{item.title}</p>
                    {item.subtitle && <p className="truncate text-muted-foreground">{item.subtitle}</p>}
                  </div>
                  {item.meta && <span className="shrink-0 text-muted-foreground">{item.meta}</span>}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </div>
  );
}

export function CoachVisualTile({
  visual,
  brands,
}: {
  visual: CoachVisual;
  brands?: readonly CoachBrand[];
}): ReactNode {
  const activeBrands = (brands ?? []).slice(0, 3);
  switch (visual) {
    case 'google': {
      const icons: CoachBrand[] = activeBrands.length > 0 ? activeBrands : ['gmail', 'google-calendar', 'google-drive'];
      return (
        <div
          aria-hidden="true"
          className="flex h-20 w-full flex-col justify-between rounded-lg border border-border bg-primary-subtle p-2.5"
        >
          <div className="flex items-center gap-1.5">
            {icons.map(brand => (
              <span
                key={brand}
                className="flex size-7 items-center justify-center rounded-md border border-border bg-card shadow-xs"
              >
                <BrandIcon brand={coachBrandToSprout[brand]} size="sm" />
              </span>
            ))}
          </div>
          <div className="flex items-center gap-1.5">
            <span className="h-1.5 w-16 rounded-full bg-primary/30" />
            <span className="h-1.5 w-10 rounded-full bg-muted-foreground/20" />
          </div>
        </div>
      );
    }
    case 'channels':
      return (
        <div
          aria-hidden="true"
          className="flex h-20 w-full flex-col justify-between rounded-lg border border-border bg-info-subtle p-2.5"
        >
          <div className="flex items-center justify-between gap-2">
            <span className="flex items-center gap-1.5 rounded-md border border-border bg-card px-2 py-1 text-xs font-medium text-foreground shadow-xs">
              <BrandIcon brand="slack" size="inline" />
              <span>#updates</span>
            </span>
            <span className="size-2 rounded-full bg-success" />
          </div>
          <div className="flex flex-col gap-1">
            <span className="h-1.5 w-24 rounded-full bg-info/30" />
            <span className="h-1.5 w-16 rounded-full bg-muted-foreground/20" />
          </div>
        </div>
      );
    case 'knowledge':
      return (
        <div
          aria-hidden="true"
          className="flex h-20 w-full flex-col justify-between rounded-lg border border-border bg-warning-subtle p-2.5"
        >
          <div className="flex items-center gap-2">
            <span className="flex size-7 items-center justify-center rounded-md border border-border bg-card text-warning shadow-xs">
              {activeBrands[0] ? (
                <BrandIcon brand={coachBrandToSprout[activeBrands[0]]} size="sm" />
              ) : (
                <BookOpenIcon size="sm" />
              )}
            </span>
            <div className="flex flex-1 flex-col gap-1">
              <span className="h-1.5 w-20 rounded-full bg-warning/40" />
              <span className="h-1.5 w-12 rounded-full bg-muted-foreground/20" />
            </div>
          </div>
          <div className="flex items-center gap-1">
            <span className="h-1.5 w-10 rounded-full bg-muted-foreground/25" />
            <span className="h-1.5 w-14 rounded-full bg-muted-foreground/15" />
          </div>
        </div>
      );
    case 'inbox':
      return (
        <div
          aria-hidden="true"
          className="flex h-20 w-full flex-col justify-between rounded-lg border border-border bg-primary-subtle p-2.5"
        >
          <div className="flex items-center justify-between">
            <span className="flex size-7 items-center justify-center rounded-md border border-border bg-card text-primary-text shadow-xs">
              {activeBrands[0] ? (
                <BrandIcon brand={coachBrandToSprout[activeBrands[0]]} size="sm" />
              ) : (
                <InboxIcon size="sm" />
              )}
            </span>
            <span className="rounded-full bg-card px-2 py-0.5 text-xs font-medium text-muted-foreground">Live</span>
          </div>
          <div className="flex flex-col gap-1">
            <span className="h-1.5 w-24 rounded-full bg-primary/30" />
            <span className="h-1.5 w-14 rounded-full bg-muted-foreground/20" />
          </div>
        </div>
      );
    case 'agent':
      return (
        <div
          aria-hidden="true"
          className="flex h-20 w-full flex-col justify-between rounded-lg border border-border bg-success-subtle p-2.5"
        >
          <div className="flex items-center justify-between gap-2">
            <span className="flex size-7 items-center justify-center rounded-md border border-border bg-card text-success shadow-xs">
              <AgentIcon size="sm" />
            </span>
            <span className="flex items-center gap-1 rounded-full bg-card px-2 py-0.5 text-xs text-muted-foreground">
              <SparklesIcon size="xs" />
              <span>Agent</span>
            </span>
          </div>
          <div className="flex items-center gap-1.5">
            <span className="h-1.5 w-20 rounded-full bg-success/35" />
            <span className="h-1.5 w-10 rounded-full bg-muted-foreground/20" />
          </div>
        </div>
      );
    case 'workflow':
      return (
        <div
          aria-hidden="true"
          className="flex h-20 w-full flex-col justify-between rounded-lg border border-border bg-info-subtle p-2.5"
        >
          <div className="flex items-center gap-1.5">
            <span className="flex size-6 items-center justify-center rounded-md border border-border bg-card text-info shadow-xs">
              <ClockIcon size="xs" />
            </span>
            <span className="h-px flex-1 bg-border" />
            <span className="flex size-6 items-center justify-center rounded-md border border-border bg-card text-info shadow-xs">
              <RepeatIcon size="xs" />
            </span>
            <span className="h-px flex-1 bg-border" />
            <span className="flex size-6 items-center justify-center rounded-md border border-border bg-card text-success shadow-xs">
              <PlugIcon size="xs" />
            </span>
          </div>
          <div className="flex items-center gap-1.5">
            <span className="h-1.5 w-20 rounded-full bg-info/30" />
            <span className="h-1.5 w-12 rounded-full bg-muted-foreground/20" />
          </div>
        </div>
      );
    case 'table':
      return (
        <div
          aria-hidden="true"
          className="flex h-20 w-full flex-col justify-between rounded-lg border border-border bg-muted p-2.5"
        >
          <div className="flex items-center gap-2">
            <span className="flex size-6 items-center justify-center rounded-md border border-border bg-card text-foreground shadow-xs">
              <DatabaseIcon size="xs" />
            </span>
            <span className="h-1.5 w-16 rounded-full bg-foreground/20" />
          </div>
          <div className="grid grid-cols-3 gap-1.5">
            <span className="h-2.5 rounded-xs bg-card" />
            <span className="h-2.5 rounded-xs bg-card" />
            <span className="h-2.5 rounded-xs bg-primary-subtle" />
          </div>
        </div>
      );
    case 'code':
      return (
        <div
          aria-hidden="true"
          className="flex h-20 w-full flex-col justify-between rounded-lg border border-border bg-muted p-2.5"
        >
          <div className="flex items-center justify-between">
            <span className="flex size-7 items-center justify-center rounded-md border border-border bg-card shadow-xs">
              <BrandIcon brand="github" size="sm" />
            </span>
            <span className="flex items-center gap-1 rounded-full bg-card px-2 py-0.5 text-xs text-muted-foreground">
              <GitPullRequestIcon size="xs" />
              <CodeIcon size="xs" />
            </span>
          </div>
          <div className="flex items-center gap-1.5">
            <span className="h-1.5 w-20 rounded-full bg-foreground/25" />
            <span className="h-1.5 w-12 rounded-full bg-success/40" />
          </div>
        </div>
      );
    case 'team':
      return (
        <div
          aria-hidden="true"
          className="flex h-20 w-full flex-col justify-between rounded-lg border border-border bg-success-subtle p-2.5"
        >
          <div className="flex items-center gap-1.5">
            <span className="flex size-7 items-center justify-center rounded-md border border-border bg-card text-success shadow-xs">
              <UsersIcon size="sm" />
            </span>
            <span className="size-5 rounded-full border border-border bg-card" />
            <span className="size-5 rounded-full border border-border bg-card" />
          </div>
          <div className="flex items-center gap-1.5">
            <span className="h-1.5 w-20 rounded-full bg-success/30" />
            <span className="h-1.5 w-10 rounded-full bg-muted-foreground/20" />
          </div>
        </div>
      );
  }
}
