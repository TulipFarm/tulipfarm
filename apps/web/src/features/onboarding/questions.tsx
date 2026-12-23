import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { z } from 'zod';
import {
  ArrowLeftIcon,
  ArrowRightIcon,
  BuildingIcon,
  ChartLineIcon,
  CheckIcon,
  CodeIcon,
  EditIcon,
  HeadsetIcon,
  LayersIcon,
  ListIcon,
  MegaphoneIcon,
  SparklesIcon,
  UsersIcon,
  ZapIcon,
} from '@tulipfarm/icons';
import { Badge } from '@tulipfarm/sprout/badge';
import { BrandIcon, type Brand } from '@tulipfarm/sprout/brand-icon';
import { Button } from '@tulipfarm/sprout/button';
import { Checkbox } from '@tulipfarm/sprout/checkbox';
import { Label } from '@tulipfarm/sprout/label';
import { MonsterAvatar, type MonsterBody, type MonsterColor } from '@tulipfarm/sprout/monster-avatar';
import { SearchField } from '@tulipfarm/sprout/search-field';
import { Spinner } from '@tulipfarm/sprout/spinner';
import {
  onboardingTools,
  onboardingWorkAreaIds,
  onboardingWorkAreas,
  type OnboardingToolId,
  type OnboardingWorkAreaId,
} from '@tulipfarm/workspaces/onboarding-catalog';
import { suggestTasks, type FirstTask } from './first-task';
import { OnboardingShell } from './shell';

export type OnboardingAnswers = {
  workAreas: OnboardingWorkAreaId[];
  tools: OnboardingToolId[];
  task?: FirstTask;
};

const progressSchema = z.object({
  step: z.enum(['work', 'tools', 'task']),
  workAreas: z.array(z.enum(onboardingWorkAreaIds)),
  tools: z.array(z.enum(onboardingTools.map(tool => tool.id))),
});
const progressKey = (id: string) => `tulipfarm:onboarding-answers:${id}`;

function restoreProgress(id: string) {
  try {
    return progressSchema.parse(JSON.parse(sessionStorage.getItem(progressKey(id)) ?? 'null'));
  } catch {
    return;
  }
}

export function clearOnboardingProgress(id: string) {
  try {
    sessionStorage.removeItem(progressKey(id));
  } catch {
    return;
  }
}

const workAreaVisuals: Record<
  OnboardingWorkAreaId,
  { subtitle: string; color: MonsterColor; body: MonsterBody; seed: string }
> = {
  engineering: { subtitle: 'PRs, bugs & deployments', color: 'blue', body: 'square', seed: 'area-engineering' },
  design: { subtitle: 'Critiques, specs & systems', color: 'pink', body: 'round', seed: 'area-design' },
  marketing: { subtitle: 'Campaigns, copy & launches', color: 'orange', body: 'cheer', seed: 'area-marketing' },
  'customer-support': { subtitle: 'Tickets, triage & replies', color: 'teal', body: 'fluffy', seed: 'area-support' },
  product: { subtitle: 'Roadmaps, specs & feedback', color: 'purple', body: 'bell', seed: 'area-product' },
  'ops-finance': { subtitle: 'Bills, vendors & books', color: 'yellow', body: 'tall', seed: 'area-ops' },
  'recruiting-people': { subtitle: 'Sourcing & onboarding', color: 'green', body: 'blob', seed: 'area-people' },
  sales: { subtitle: 'Pipeline, follow-ups & prep', color: 'red', body: 'anteater', seed: 'area-sales' },
  productivity: { subtitle: 'Inbox, calendar & briefs', color: 'lime', body: 'round', seed: 'area-productivity' },
};

const toolCategories: Record<OnboardingToolId, string> = {
  google: 'Workspace',
  microsoft: 'Workspace',
  notion: 'Docs & wiki',
  slack: 'Team chat',
  github: 'Code & PRs',
  linear: 'Issue tracking',
  jira: 'Issue tracking',
  confluence: 'Docs & wiki',
  figma: 'Design',
  hubspot: 'CRM',
  stripe: 'Billing',
  calendly: 'Scheduling',
  trello: 'Boards',
  clickup: 'Projects',
  asana: 'Projects',
  airtable: 'Databases',
  zendesk: 'Support',
  dropbox: 'Files',
  gmail: 'Email',
  'google-calendar': 'Calendar',
  'google-drive': 'Files',
  'google-sheets': 'Spreadsheets',
  gitlab: 'Code & PRs',
  shopify: 'Commerce',
  discord: 'Community',
};

function TaskIcon({ id }: { id: string }) {
  const [kind] = id.split('.');
  const icons: Record<string, typeof CodeIcon> = {
    bug: CodeIcon,
    reply: HeadsetIcon,
    notes: ListIcon,
    design: EditIcon,
    launch: MegaphoneIcon,
    brief: LayersIcon,
    payments: BuildingIcon,
    interview: UsersIcon,
    'follow-up': ChartLineIcon,
    update: ZapIcon,
  };
  const Icon = icons[kind ?? ''] ?? SparklesIcon;
  return <Icon size="md" aria-hidden="true" />;
}

function WorkAreaIcon({ id }: { id: OnboardingWorkAreaId }) {
  switch (id) {
    case 'engineering':
      return <CodeIcon size="md" aria-hidden="true" />;
    case 'design':
      return <EditIcon size="md" aria-hidden="true" />;
    case 'marketing':
      return <MegaphoneIcon size="md" aria-hidden="true" />;
    case 'customer-support':
      return <HeadsetIcon size="md" aria-hidden="true" />;
    case 'product':
      return <LayersIcon size="md" aria-hidden="true" />;
    case 'ops-finance':
      return <BuildingIcon size="md" aria-hidden="true" />;
    case 'recruiting-people':
      return <UsersIcon size="md" aria-hidden="true" />;
    case 'sales':
      return <ChartLineIcon size="md" aria-hidden="true" />;
    case 'productivity':
      return <ZapIcon size="md" aria-hidden="true" />;
  }
}

function toggle<T>(items: T[], item: T) {
  return items.includes(item) ? items.filter(value => value !== item) : [...items, item];
}

export function OnboardingQuestions({
  id,
  offerTasks,
  busy,
  verification,
  onFinish,
}: {
  id: string;
  offerTasks: boolean;
  busy: boolean;
  verification: ReactNode;
  onFinish: (answers: OnboardingAnswers) => void;
}) {
  const [saved] = useState(() => restoreProgress(id));
  const [step, setStep] = useState(saved?.step ?? 'work');
  const [workAreas, setWorkAreas] = useState<OnboardingWorkAreaId[]>(saved?.workAreas ?? []);
  const [tools, setTools] = useState<OnboardingToolId[]>(saved?.tools ?? []);
  const [toolQuery, setToolQuery] = useState('');
  const [picked, setPicked] = useState<string>();
  useEffect(() => {
    try {
      sessionStorage.setItem(progressKey(id), JSON.stringify({ step, workAreas, tools }));
    } catch {
      return;
    }
  }, [id, step, workAreas, tools]);
  const filteredTools = useMemo(() => {
    const query = toolQuery.trim().toLowerCase();
    return onboardingTools.filter(tool => tool.label.toLowerCase().includes(query));
  }, [toolQuery]);
  const steps = offerTasks ? ['work', 'tools', 'task'] : ['work', 'tools'];

  function finish(task?: FirstTask) {
    setPicked(task?.id);
    onFinish({ workAreas, tools, ...(task ? { task } : {}) });
  }

  return (
    <OnboardingShell badge={`Question ${steps.indexOf(step) + 1} of ${steps.length}`}>
      <main className="flex flex-1 flex-col items-center justify-center px-4 pb-16 pt-4 sm:px-6 [@media(max-height:900px)]:py-3">
        {step === 'work' && (
          <section
            aria-labelledby="onboarding-work-title"
            className="w-full max-w-4xl space-y-8 [@media(max-height:900px)]:space-y-4"
          >
            <header className="space-y-2 text-center">
              <div className="flex justify-center [@media(max-height:700px)]:hidden">
                <Badge variant="outline">Personalize your workspace</Badge>
              </div>
              <h1 id="onboarding-work-title" className="text-3xl font-semibold tracking-tight sm:text-4xl">
                What will you be working on most?
              </h1>
              <p className="mx-auto max-w-lg text-sm text-muted-foreground">
                {workAreas.length > 0
                  ? `${workAreas.length} selected. We’ll use these to suggest where to start.`
                  : 'Pick as many as you like. We’ll use them to suggest where to start.'}
              </p>
            </header>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
              {onboardingWorkAreas.map(area => {
                const selected = workAreas.includes(area.id);
                const visual = workAreaVisuals[area.id];
                return (
                  <div key={area.id} className="relative">
                    <Label>
                      <span className="sr-only">
                        <Checkbox
                          checked={selected}
                          onCheckedChange={() => setWorkAreas(current => toggle(current, area.id))}
                        />
                      </span>
                      <div
                        className={
                          selected
                            ? 'group relative flex min-h-36 w-full -translate-y-0.5 cursor-pointer flex-col justify-between overflow-hidden rounded-2xl border border-primary bg-primary/5 p-5 text-left shadow-sm ring-2 ring-primary/25 transition-all duration-200 [@media(max-height:900px)]:min-h-24 [@media(max-height:900px)]:p-3'
                            : 'group relative flex min-h-36 w-full cursor-pointer flex-col justify-between overflow-hidden rounded-2xl border border-border bg-card p-5 text-left shadow-xs transition-all duration-200 hover:-translate-y-0.5 hover:border-foreground/25 hover:shadow-md [@media(max-height:900px)]:min-h-24 [@media(max-height:900px)]:p-3'
                        }
                      >
                        <div className="relative z-10 flex items-start justify-between gap-2 [@media(max-height:900px)]:[&>span:first-child]:size-7">
                          <span
                            className={
                              selected
                                ? 'flex size-10 items-center justify-center rounded-xl bg-primary text-primary-foreground shadow-xs transition-colors'
                                : 'flex size-10 items-center justify-center rounded-xl bg-muted text-foreground/80 transition-colors group-hover:bg-accent group-hover:text-foreground'
                            }
                          >
                            <WorkAreaIcon id={area.id} />
                          </span>
                          <span
                            className={
                              selected
                                ? 'flex size-6 items-center justify-center rounded-full bg-primary text-primary-foreground shadow-xs transition-all'
                                : 'flex size-6 items-center justify-center rounded-full border border-border/80 bg-background/60 transition-all group-hover:border-foreground/30'
                            }
                            aria-hidden="true"
                          >
                            {selected && <CheckIcon size="xs" aria-hidden="true" />}
                          </span>
                        </div>
                        <div className="relative z-10 space-y-1 pr-14">
                          <span className="block text-base font-semibold tracking-tight text-foreground">
                            {area.label}
                          </span>
                          <span className="block text-xs leading-snug text-muted-foreground">{visual.subtitle}</span>
                        </div>
                        <div
                          className={
                            selected
                              ? 'pointer-events-none absolute -bottom-2 -right-1 scale-110 -rotate-3 opacity-100 transition-all duration-200'
                              : 'pointer-events-none absolute -bottom-3 -right-1 opacity-75 transition-all duration-200 group-hover:-translate-y-1 group-hover:scale-110 group-hover:-rotate-6 group-hover:opacity-100'
                          }
                          aria-hidden="true"
                        >
                          <MonsterAvatar
                            agentId={visual.seed}
                            color={visual.color}
                            body={visual.body}
                            size={60}
                            animated={false}
                          />
                        </div>
                      </div>
                    </Label>
                  </div>
                );
              })}
            </div>
            <div className="mx-auto flex w-full max-w-xs flex-col gap-2.5 pt-2 sm:flex-row-reverse sm:[&>button]:flex-1">
              <Button type="button" size="lg" shape="pill" onClick={() => setStep('tools')}>
                {workAreas.length > 0 ? `Next (${workAreas.length} selected)` : 'Next'}
                <ArrowRightIcon aria-hidden="true" />
              </Button>
            </div>
          </section>
        )}

        {step === 'tools' && (
          <section
            aria-labelledby="onboarding-tools-title"
            className="w-full max-w-4xl space-y-7 [@media(max-height:900px)]:space-y-4"
          >
            <header className="space-y-3 text-center">
              <div className="flex justify-center">
                <Badge variant="outline">No connections required</Badge>
              </div>
              <h1 id="onboarding-tools-title" className="text-3xl font-semibold tracking-tight sm:text-4xl">
                What do you use every day?
              </h1>
              <p className="mx-auto max-w-lg text-sm text-muted-foreground">
                Pick the tools you use to personalize your suggestions. This won’t connect any accounts.
              </p>
            </header>
            <div className="mx-auto w-full max-w-md">
              <SearchField
                label="Search tools"
                placeholder="Search tools..."
                value={toolQuery}
                onChange={setToolQuery}
              />
            </div>
            {filteredTools.length === 0 ? (
              <p className="py-10 text-center text-sm text-muted-foreground">
                No tools match “{toolQuery}”. You can still continue and connect any tool later.
              </p>
            ) : (
              <div className="relative grid max-h-96 grid-cols-1 gap-3 overflow-y-auto p-1 sm:grid-cols-3 [@media(max-height:740px)]:max-h-64">
                {filteredTools.map(tool => {
                  const selected = tools.includes(tool.id);
                  return (
                    <div key={tool.id} className="relative">
                      <Label>
                        <span className="sr-only">
                          <Checkbox
                            checked={selected}
                            onCheckedChange={() => setTools(current => toggle(current, tool.id))}
                          />
                        </span>
                        <div
                          className={
                            selected
                              ? 'group flex min-h-16 w-full -translate-y-0.5 cursor-pointer items-center justify-between gap-3 rounded-2xl border border-primary bg-primary/5 px-4 py-3 text-left shadow-sm ring-2 ring-primary/20 transition-all duration-150'
                              : 'group flex min-h-16 w-full cursor-pointer items-center justify-between gap-3 rounded-2xl border border-border bg-card px-4 py-3 text-left shadow-xs transition-all duration-150 hover:-translate-y-0.5 hover:border-foreground/25 hover:shadow-sm'
                          }
                        >
                          <div className="flex min-w-0 items-center gap-3">
                            <span
                              className={
                                selected
                                  ? 'flex size-10 shrink-0 items-center justify-center rounded-xl bg-background shadow-xs ring-1 ring-primary/20'
                                  : 'flex size-10 shrink-0 items-center justify-center rounded-xl bg-muted/70 transition-colors group-hover:bg-accent'
                              }
                            >
                              <BrandIcon brand={tool.id as Brand} size="md" />
                            </span>
                            <div className="min-w-0">
                              <span className="block truncate text-sm font-medium text-foreground">{tool.label}</span>
                              <span className="block truncate text-xs text-muted-foreground">
                                {toolCategories[tool.id]}
                              </span>
                            </div>
                          </div>
                          <span
                            className={
                              selected
                                ? 'flex size-5 shrink-0 items-center justify-center rounded-full bg-primary text-primary-foreground'
                                : 'flex size-5 shrink-0 items-center justify-center rounded-full border border-border/80'
                            }
                            aria-hidden="true"
                          >
                            {selected && <CheckIcon size="xs" aria-hidden="true" />}
                          </span>
                        </div>
                      </Label>
                    </div>
                  );
                })}
              </div>
            )}
            <div className="mx-auto flex w-full max-w-xs flex-col gap-2.5 pt-2 sm:flex-row-reverse sm:[&>button]:flex-1">
              <Button
                type="button"
                size="lg"
                shape="pill"
                disabled={busy}
                onClick={() => (offerTasks ? setStep('task') : finish())}
              >
                {offerTasks ? (tools.length > 0 ? `Next (${tools.length} selected)` : 'Next') : 'Continue'}
                <ArrowRightIcon aria-hidden="true" />
              </Button>
              <Button
                type="button"
                variant="secondary"
                size="lg"
                shape="pill"
                disabled={busy}
                onClick={() => setStep('work')}
              >
                <ArrowLeftIcon aria-hidden="true" />
                Back
              </Button>
            </div>
            {busy && (
              <p role="status" className="text-center text-sm text-muted-foreground">
                Getting your workspace ready…
              </p>
            )}
          </section>
        )}

        {step === 'task' && (
          <section aria-labelledby="onboarding-task-title" className="w-full max-w-xl space-y-5 text-center">
            <header className="space-y-3">
              <h1 id="onboarding-task-title" className="text-balance text-3xl font-semibold tracking-tight">
                What would you like to try first?
              </h1>
              <p className="text-muted-foreground">
                Choose an example to open in chat. You can edit it before sending.
              </p>
            </header>
            <div className="mx-auto grid max-w-lg gap-3">
              {suggestTasks(workAreas, tools).map(sample => (
                <div
                  key={sample.id}
                  className="relative grid min-h-16 items-center rounded-2xl border bg-card px-3 py-2 hover:bg-accent focus-within:ring-2"
                >
                  <Button
                    variant="ghost"
                    size="lg"
                    disabled={busy}
                    aria-label={sample.title}
                    onClick={() => finish(sample)}
                  >
                    <span className="flex w-full items-center gap-3 text-left after:absolute after:inset-0">
                      <span
                        className="flex size-9 shrink-0 items-center justify-center rounded-xl bg-muted"
                        aria-hidden="true"
                      >
                        <TaskIcon id={sample.id} />
                      </span>
                      <span className="flex-1 whitespace-normal text-sm font-medium">{sample.title}</span>
                      {busy && picked === sample.id ? (
                        <Spinner aria-hidden="true" />
                      ) : (
                        <ArrowRightIcon aria-hidden="true" />
                      )}
                    </span>
                  </Button>
                </div>
              ))}
            </div>
            {busy && (
              <p role="status" className="text-center text-sm text-muted-foreground">
                Getting your workspace ready…
              </p>
            )}
            <div className="grid gap-2">
              <Button variant="ghost" disabled={busy} onClick={() => finish()}>
                Start with an empty chat
              </Button>
              <Button variant="ghost" size="sm" disabled={busy} onClick={() => setStep('tools')}>
                <ArrowLeftIcon aria-hidden="true" />
                Back
              </Button>
            </div>
          </section>
        )}
      </main>
      {verification}
    </OnboardingShell>
  );
}
