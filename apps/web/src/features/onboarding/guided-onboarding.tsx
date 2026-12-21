import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate, useRouterState } from '@tanstack/react-router';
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
import { Alert, AlertDescription, AlertTitle } from '@tulipfarm/sprout/alert';
import { Badge } from '@tulipfarm/sprout/badge';
import { BrandIcon, type Brand } from '@tulipfarm/sprout/brand-icon';
import { Button } from '@tulipfarm/sprout/button';
import { Checkbox } from '@tulipfarm/sprout/checkbox';
import { Field } from '@tulipfarm/sprout/field';
import { Input } from '@tulipfarm/sprout/input';
import { Label } from '@tulipfarm/sprout/label';
import {
  MonsterAvatar,
  monsterAvatar,
  monsterAvatarParts,
  type MonsterAvatarConfig,
  type MonsterBody,
  type MonsterColor,
} from '@tulipfarm/sprout/monster-avatar';
import { SearchField } from '@tulipfarm/sprout/search-field';
import { Spinner } from '@tulipfarm/sprout/spinner';
import { Textarea } from '@tulipfarm/sprout/textarea';
import {
  onboardingAgentTemplates,
  onboardingTools,
  onboardingWorkAreaIds,
  onboardingWorkAreas,
  type OnboardingAgentTemplate,
  type OnboardingToolId,
  type OnboardingWorkAreaId,
} from '@tulipfarm/workspaces/onboarding-catalog';
import {
  emptyOnboardingProfile,
  type OnboardingFirstAgent,
  type SaveOnboardingDetails,
} from '@tulipfarm/workspaces/onboarding-contracts';
import { accountExistsMessage, AuthForm, SignInAvailable } from '@/features/auth/form';
import { PublicAuthQueryProvider } from '@/features/auth/public-query';
import { AuthVerification } from '@/features/auth/verification';
import { provisionFirstAgent, rememberPendingFirstAgent } from '@/features/onboarding/first-agent';
import {
  completeOnboarding,
  newOnboardingToken,
  saveOnboarding,
  saveOnboardingPreferences,
  waitForWorkspace,
  retryProtection,
  protectionUnavailable,
} from '@/lib/onboarding';
import { WorkspaceRequestError } from '@/lib/workspaces';

import { suggestTasks, type FirstTask } from './first-task';

const signupProgress = z.object({
  step: z.enum(['welcome', 'task', 'work', 'tools', 'agent', 'account']),
  workspaceName: z.string(),
  workAreas: z.array(z.enum(onboardingWorkAreaIds)),
  tools: z.array(z.enum(onboardingTools.map(tool => tool.id))),
  taskId: z.string().optional(),
  agentName: z.string(),
  agentInstructions: z.string(),
  selectedTemplateId: z.string().nullable(),
  agentTouched: z.boolean(),
  color: z.enum(monsterAvatarParts.color),
  body: z.enum(monsterAvatarParts.body),
});
type Step = z.infer<typeof signupProgress>['step'];

const signupKey = 'tulipfarm:signup';

function restoreSignup() {
  try {
    const saved = JSON.parse(sessionStorage.getItem(signupKey) ?? 'null');
    if (!saved || saved.entry !== window.history.state?.__TSR_key || saved.expiresAt <= Date.now()) return;
    const progress = signupProgress.parse(saved);
    const task = suggestTasks(progress.workAreas, progress.tools).find(item => item.id === progress.taskId);
    if (progress.taskId && !task) return;
    return { ...progress, task };
  } catch {
    return;
  }
}

const showcaseAgents: readonly { id: string; label: string; color: MonsterColor; body: MonsterBody }[] = [
  { id: 'invoice-chaser', label: 'Invoice Chaser', color: 'orange', body: 'round' },
  { id: 'weekly-standup', label: 'Weekly Standup', color: 'teal', body: 'fluffy' },
  { id: 'sales-forecast', label: 'Sales Forecast', color: 'blue', body: 'bell' },
];

const colorChoices: readonly MonsterColor[] = monsterAvatarParts.color.slice(0, 9);
const bodyChoices: readonly MonsterBody[] = monsterAvatarParts.body.slice(0, 8);

const workAreaVisuals: Record<
  OnboardingWorkAreaId,
  { subtitle: string; color: MonsterColor; body: MonsterBody; seed: string }
> = {
  engineering: { subtitle: 'PRs, bugs & deployments', color: 'blue', body: 'square', seed: 'area-engineering' },
  design: { subtitle: 'Critiques, specs & systems', color: 'pink', body: 'round', seed: 'area-design' },
  marketing: { subtitle: 'Campaigns, copy & launches', color: 'orange', body: 'cheer', seed: 'area-marketing' },
  'customer-support': { subtitle: 'Tickets, triage & replies', color: 'teal', body: 'fluffy', seed: 'area-support' },
  product: { subtitle: 'Roadmaps, specs & feedback', color: 'purple', body: 'bell', seed: 'area-product' },
  'ops-finance': { subtitle: 'Invoices, vendors & books', color: 'yellow', body: 'tall', seed: 'area-ops' },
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

function rankTemplates(
  workAreas: readonly OnboardingWorkAreaId[],
  tools: readonly OnboardingToolId[],
): OnboardingAgentTemplate[] {
  const areaSet = new Set(workAreas);
  const toolSet = new Set(tools);
  return [...onboardingAgentTemplates].sort((left, right) => {
    const leftArea = left.workAreas.filter(area => areaSet.has(area)).length;
    const rightArea = right.workAreas.filter(area => areaSet.has(area)).length;
    const leftTool = left.tools.filter(tool => toolSet.has(tool)).length;
    const rightTool = right.tools.filter(tool => toolSet.has(tool)).length;
    return rightArea * 3 + rightTool - (leftArea * 3 + leftTool);
  });
}

function buildOnboardingSummaryMessages(
  workspaceName: string,
  workAreas: readonly OnboardingWorkAreaId[],
  tools: readonly OnboardingToolId[],
  agent: OnboardingFirstAgent,
) {
  const areaNames = workAreas
    .map(id => onboardingWorkAreas.find(area => area.id === id)?.label)
    .filter((label): label is NonNullable<typeof label> => label !== undefined);
  const toolNames = tools
    .map(id => onboardingTools.find(tool => tool.id === id)?.label)
    .filter((label): label is NonNullable<typeof label> => label !== undefined);
  const parts = [
    `Workspace: ${workspaceName}`,
    areaNames.length ? `Main work areas: ${areaNames.join(', ')}` : null,
    toolNames.length ? `Everyday tools: ${toolNames.join(', ')}` : null,
    `First agent: ${agent.name} — ${agent.instructions}`,
  ].filter((part): part is string => Boolean(part));
  return [
    {
      role: 'assistant' as const,
      content:
        'What kind of work do you mainly do, what tools do you use every day, and what should your first agent handle?',
    },
    { role: 'user' as const, content: parts.join('\n').slice(0, 2000) },
  ];
}

export function GuidedOnboarding({
  mode,
  initialPrompt,
  redirectAfter,
  onWorkspaceCreated,
}: {
  mode: 'fresh-user' | 'new-workspace';
  initialPrompt?: string | null;
  redirectAfter?: string | undefined;
  onWorkspaceCreated?: () => Promise<void>;
}) {
  const navigate = useNavigate();
  const destination = useRouterState({ select: state => state.location.href });
  const offerTasks = !initialPrompt && !redirectAfter;
  const rememberSignup = mode === 'fresh-user' && !initialPrompt;
  const [saved] = useState(() => (rememberSignup ? restoreSignup() : undefined));
  const [task, setTask] = useState<FirstTask | undefined>(saved?.task);
  const [step, setStep] = useState<Step>(saved?.step ?? 'welcome');
  const [workspaceName, setWorkspaceName] = useState(saved?.workspaceName ?? '');
  const [workspaceSubmitted, setWorkspaceSubmitted] = useState(false);
  const [workAreas, setWorkAreas] = useState<OnboardingWorkAreaId[]>(saved?.workAreas ?? []);
  const [tools, setTools] = useState<OnboardingToolId[]>(saved?.tools ?? []);
  const [toolQuery, setToolQuery] = useState('');
  const [agentName, setAgentName] = useState(
    () => saved?.agentName ?? (initialPrompt ? 'My Assistant' : 'Chief of Staff'),
  );
  const [agentInstructions, setAgentInstructions] = useState(
    () => saved?.agentInstructions ?? (initialPrompt?.trim() || onboardingAgentTemplates[0].instructions),
  );
  const [selectedTemplateId, setSelectedTemplateId] = useState<string | null>(() =>
    saved ? saved.selectedTemplateId : initialPrompt ? null : onboardingAgentTemplates[0].id,
  );
  const [avatarConfig, setAvatarConfig] = useState<MonsterAvatarConfig>(() => {
    const avatar = monsterAvatar(selectedTemplateId ?? 'chief-of-staff');
    return saved ? { ...avatar, color: saved.color, body: saved.body } : avatar;
  });
  const [agentTouched, setAgentTouched] = useState(saved?.agentTouched ?? Boolean(initialPrompt));
  useEffect(() => {
    if (!rememberSignup) return;
    const save = () => {
      try {
        sessionStorage.setItem(
          signupKey,
          JSON.stringify({
            entry: window.history.state?.__TSR_key,
            expiresAt: Date.now() + 30 * 60_000,
            step,
            workspaceName,
            workAreas,
            tools,
            taskId: step === 'account' ? task?.id : undefined,
            agentName,
            agentInstructions,
            selectedTemplateId,
            agentTouched,
            color: avatarConfig.color,
            body: avatarConfig.body,
          }),
        );
      } catch {
        return;
      }
    };
    window.addEventListener('pagehide', save);
    return () => window.removeEventListener('pagehide', save);
  }, [
    rememberSignup,
    step,
    workspaceName,
    workAreas,
    tools,
    task,
    agentName,
    agentInstructions,
    selectedTemplateId,
    agentTouched,
    avatarConfig,
  ]);
  const [agentSubmitted, setAgentSubmitted] = useState(false);
  const [authPending, setAuthPending] = useState(false);
  const [creating, setCreating] = useState<'idle' | 'workspace' | 'saving' | 'agent'>('idle');
  const [retrying, setRetrying] = useState(false);
  const creation = useRef<ReturnType<typeof completeOnboarding> | null>(null);
  const [retryToken, setRetryToken] = useState<string>();
  const selection = useRef(0);
  useEffect(
    () => () => {
      creation.current = null;
      savedDraft.current = null;
      selection.current++;
    },
    [],
  );
  const [createError, setCreateError] = useState('');
  const [challengeToken, setChallengeToken] = useState<string | null>(null);
  const [challengeAttempt, setChallengeAttempt] = useState(0);
  const submitting = useRef(false);
  const savedDraft = useRef<{ payload: string; token: string; expiresAt: number | null } | null>(null);

  const rankedTemplates = useMemo(() => rankTemplates(workAreas, tools), [workAreas, tools]);

  useEffect(() => {
    if (agentTouched || rankedTemplates.length === 0) return;
    const top = rankedTemplates[0]!;
    setSelectedTemplateId(top.id);
    setAgentName(top.name);
    setAgentInstructions(top.instructions);
    setAvatarConfig(monsterAvatar(top.id));
  }, [agentTouched, rankedTemplates]);

  const filteredTools = useMemo(() => {
    const normalized = toolQuery.trim().toLowerCase();
    if (!normalized) return onboardingTools;
    return onboardingTools.filter(tool => tool.label.toLowerCase().includes(normalized));
  }, [toolQuery]);

  const steps: Step[] = ['welcome', 'work', 'tools'];
  if (offerTasks) steps.push('task');
  if (!offerTasks || step === 'agent' || (step === 'account' && !task)) steps.push('agent');
  if (mode === 'fresh-user') steps.push('account');

  const returnError = mode === 'fresh-user' ? new URLSearchParams(window.location.search).get('error') : null;

  const toggleWorkArea = useCallback((id: OnboardingWorkAreaId) => {
    setWorkAreas(current => (current.includes(id) ? current.filter(item => item !== id) : [...current, id]));
  }, []);

  const toggleTool = useCallback((id: OnboardingToolId) => {
    setTools(current => (current.includes(id) ? current.filter(item => item !== id) : [...current, id]));
  }, []);

  const applyTemplate = useCallback((template: OnboardingAgentTemplate) => {
    setAgentTouched(true);
    setSelectedTemplateId(template.id);
    setAgentName(template.name);
    setAgentInstructions(template.instructions);
    setAvatarConfig(monsterAvatar(template.id));
  }, []);

  const buildDraftDetails = useCallback(
    (sample?: FirstTask): SaveOnboardingDetails => {
      const trimmedName = workspaceName.trim() || 'My Workspace';
      if (sample)
        return {
          name: trimmedName,
          accountType: 'business',
          messages: [],
          profile: { ...emptyOnboardingProfile, workAreas, tools, sampleTask: true },
        };
      const firstAgent: OnboardingFirstAgent = {
        name: agentName.trim() || 'My Assistant',
        instructions: agentInstructions.trim() || onboardingAgentTemplates[0].instructions,
        ...(selectedTemplateId ? { templateId: selectedTemplateId } : {}),
      };
      return {
        name: trimmedName,
        accountType: 'business',
        messages: buildOnboardingSummaryMessages(trimmedName, workAreas, tools, firstAgent),
        profile: {
          ...emptyOnboardingProfile,
          about: firstAgent.instructions.slice(0, 300),
          workAreas,
          tools,
          firstAgent,
        },
      };
    },
    [workspaceName, agentName, agentInstructions, selectedTemplateId, workAreas, tools],
  );

  const prepareDraft = useCallback(async (details: SaveOnboardingDetails) => {
    const serialized = JSON.stringify(details);
    if (
      savedDraft.current?.payload !== serialized ||
      (savedDraft.current.expiresAt !== null && savedDraft.current.expiresAt <= Date.now())
    ) {
      savedDraft.current = { payload: serialized, token: newOnboardingToken(), expiresAt: null };
    }
    const draft = savedDraft.current;
    if (draft.expiresAt === null) {
      const saved = await saveOnboarding(draft.token, details);
      draft.expiresAt = Date.parse(saved.expiresAt);
    }
    return draft.token;
  }, []);

  const workspaceDraft = useMemo(
    () => ({
      validate: () => Boolean(workspaceName.trim() && (task || (agentName.trim() && agentInstructions.trim()))),
      prepare: async () => {
        const details = buildDraftDetails(task);
        const token = await retryProtection(
          () => prepareDraft(details),
          () => savedDraft.current !== null,
        );
        return `/onboarding#token=${token}${task ? `&task=${task.id}` : ''}`;
      },
    }),
    [workspaceName, agentName, agentInstructions, buildDraftDetails, task, prepareDraft],
  );

  const startWorkspace = () => {
    if (creation.current || challengeToken === null) return;
    setCreateError('');
    const details: SaveOnboardingDetails = { name: workspaceName.trim(), accountType: 'business', messages: [] };
    creation.current = retryProtection(
      async () => completeOnboarding(retryToken ?? (await prepareDraft(details)), challengeToken),
      () => creation.current !== null,
      setRetrying,
    );
    void creation.current.then(
      () => onWorkspaceCreated?.().catch(() => {}),
      error => {
        if (!creation.current) return;
        creation.current = null;
        if (
          savedDraft.current?.expiresAt &&
          !protectionUnavailable(error) &&
          (!(error instanceof WorkspaceRequestError) || error.status >= 500 || error.status === 408)
        ) {
          setRetryToken(savedDraft.current.token);
        }
        setTask(undefined);
        setStep('welcome');
        setChallengeToken(null);
        setChallengeAttempt(value => value + 1);
        if (error instanceof WorkspaceRequestError && error.status === 401) {
          void navigate({ to: '/login', search: { redirect: destination }, replace: true });
          return;
        }
        setCreateError(
          protectionUnavailable(error)
            ? 'We couldn’t create your workspace right now. Your answers are still here. Try again.'
            : error instanceof WorkspaceRequestError && error.status === 429
              ? 'Too many workspace creation attempts. Please wait before trying again.'
              : error instanceof WorkspaceRequestError
                ? error.message
                : 'We could not finish creating your workspace. Your answers are still here. Try again.',
        );
      },
    );
    setStep('work');
  };

  const cancelSelection = () => {
    selection.current++;
    setCreateError('');
    submitting.current = false;
    setCreating('idle');
    setTask(undefined);
  };

  const handleSignedInCreate = async (sample?: FirstTask) => {
    if (!sample) setAgentSubmitted(true);
    if (!sample && (!agentName.trim() || !agentInstructions.trim())) return;
    if (submitting.current || !creation.current || !savedDraft.current) return;
    const attempt = ++selection.current;
    const active = () => selection.current === attempt;
    submitting.current = true;
    setCreating('workspace');
    setCreateError('');
    try {
      const details = buildDraftDetails(sample);
      const firstAgent = details.profile?.firstAgent;
      const workspace = await creation.current;
      if (!active()) return;
      const ready = workspace.status === 'ready' || (await waitForWorkspace(workspace.id, active));
      if (!active()) return;
      setCreating(firstAgent ? 'agent' : 'saving');
      await saveOnboardingPreferences(savedDraft.current.token, workspace.id, details);
      if (!active()) return;
      if (ready) {
        const createdAgent = firstAgent && (await provisionFirstAgent(workspace.id, firstAgent));
        if (createdAgent) {
          await navigate({
            to: '/$workspaceSlug/agents/$agentId',
            params: { workspaceSlug: workspace.slug, agentId: createdAgent.agentId },
            replace: true,
          });
        } else if (redirectAfter) {
          await navigate({ href: redirectAfter, replace: true });
        } else {
          await navigate({
            to: '/$workspaceSlug',
            params: { workspaceSlug: workspace.slug },
            search: sample ? { prompt: sample.prompt } : {},
            replace: true,
          });
        }
      } else {
        if (firstAgent) rememberPendingFirstAgent(workspace.id, firstAgent);
        await navigate({
          to: '/workspace-setups/$setupId',
          params: { setupId: workspace.id },
          hash: sample ? `task=${sample.id}` : '',
          search: redirectAfter ? { redirect: redirectAfter } : {},
          replace: true,
        });
      }
    } catch (error) {
      if (!active()) return;
      if (!creation.current) {
        setCreating('idle');
        submitting.current = false;
        return;
      }
      if (error instanceof WorkspaceRequestError && error.status === 401) {
        await navigate({ to: '/login', search: { redirect: destination }, replace: true });
        return;
      }
      setCreateError('Your workspace was created. We couldn’t finish setup. Try again.');
      setCreating('idle');
      setTask(undefined);
      submitting.current = false;
    }
  };

  const busy = creating !== 'idle' || authPending;
  const locked = busy && creating !== 'workspace';

  const workspaceNameInvalid = workspaceSubmitted && !workspaceName.trim();
  const agentNameInvalid = agentSubmitted && !agentName.trim();
  const agentInstructionsInvalid = agentSubmitted && !agentInstructions.trim();

  return (
    <PublicAuthQueryProvider>
      <div className="workspace-viewport flex h-dvh flex-col overflow-y-auto bg-background text-foreground">
        <header className="flex items-center justify-between px-6 py-5 sm:px-10 [@media(max-height:900px)]:py-3">
          <div className="flex items-center gap-3">
            <img src="/logo-ink.svg" alt="TulipFarm" className="h-7 dark:hidden" />
            <img src="/logo-white.svg" alt="TulipFarm" className="hidden h-7 dark:block" />
            <Badge variant="outline">Step {steps.indexOf(step) + 1}</Badge>
          </div>
          <nav aria-label="Onboarding navigation" className="flex items-center gap-3">
            {mode === 'fresh-user' ? (
              <Button
                variant="ghost"
                size="sm"
                nativeButton={false}
                render={<Link to="/login" search={{ redirect: '/' }} />}
              >
                Log in
              </Button>
            ) : (
              <>
                <Button variant="ghost" size="sm" nativeButton={false} render={<Link to="/" />}>
                  Back to TulipFarm
                </Button>
                <Button
                  variant="ghost"
                  size="sm"
                  nativeButton={false}
                  render={<Link to="/logout" search={{ redirect: destination }} />}
                >
                  Log out
                </Button>
              </>
            )}
          </nav>
        </header>

        <main className="flex flex-1 flex-col items-center justify-center px-4 pb-16 pt-4 sm:px-6 [@media(max-height:900px)]:py-3">
          {retrying && (
            <p role="status" className="text-sm text-muted-foreground">
              Retrying in 5 seconds.
            </p>
          )}
          {step === 'welcome' && (
            <section aria-labelledby="onboarding-welcome-title" className="w-full max-w-xl space-y-8 text-center">
              <div className="flex items-center justify-center gap-6">
                {showcaseAgents.map(item => (
                  <div key={item.id} className="flex flex-col items-center gap-2">
                    <MonsterAvatar agentId={item.id} color={item.color} body={item.body} size={76} label={item.label} />
                    <span className="rounded-full border border-border bg-card px-3 py-1 text-xs font-medium text-muted-foreground">
                      {item.label}
                    </span>
                  </div>
                ))}
              </div>
              <header className="space-y-3">
                <h1 id="onboarding-welcome-title" className="text-3xl font-semibold tracking-tight sm:text-4xl">
                  {mode === 'fresh-user' ? 'Meet TulipFarm' : 'Set up your new workspace'}
                </h1>
                <p className="mx-auto max-w-md text-base text-muted-foreground">
                  {offerTasks
                    ? 'Tell us what you work on and which tools you use. We’ll suggest a task to try in chat.'
                    : 'Tell us what you work on and what tools you use, and we’ll launch your first agent.'}
                </p>
              </header>
              {returnError !== null && (
                <div className="mx-auto max-w-md text-left">
                  <Alert variant="destructive">
                    <AlertDescription>
                      {returnError === 'ACCOUNT_EXISTS'
                        ? accountExistsMessage
                        : 'Sign-in did not finish. Please try again.'}
                    </AlertDescription>
                  </Alert>
                </div>
              )}
              <form
                noValidate
                className="mx-auto w-full max-w-sm space-y-5 text-left"
                onSubmit={event => {
                  event.preventDefault();
                  setWorkspaceSubmitted(true);
                  if (!workspaceName.trim()) return;
                  if (mode === 'new-workspace') startWorkspace();
                  else setStep('work');
                }}
              >
                <Field
                  label="Workspace name"
                  id="guided-workspace-name"
                  required
                  error={workspaceNameInvalid ? 'Enter a workspace name.' : undefined}
                >
                  <Input
                    id="guided-workspace-name"
                    name="workspace-name"
                    scale="lg"
                    placeholder="Acme, Inc."
                    autoComplete="organization"
                    maxLength={80}
                    required
                    value={workspaceName}
                    readOnly={!!retryToken}
                    aria-invalid={workspaceNameInvalid}
                    onChange={event => setWorkspaceName(event.target.value)}
                  />
                </Field>
                {mode === 'new-workspace' && (
                  <AuthVerification key={challengeAttempt} action="create_workspace" onToken={setChallengeToken} />
                )}
                {createError && (
                  <Alert variant="destructive">
                    <AlertDescription>{createError}</AlertDescription>
                  </Alert>
                )}
                <div className="grid">
                  <Button
                    type="submit"
                    size="lg"
                    shape="pill"
                    disabled={mode === 'new-workspace' && challengeToken === null}
                  >
                    {mode === 'new-workspace' ? 'Create workspace' : 'Next'}
                    <ArrowRightIcon aria-hidden="true" />
                  </Button>
                </div>
              </form>
            </section>
          )}

          {step === 'task' && (
            <section aria-labelledby="onboarding-task-title" className="w-full max-w-xl space-y-5 text-center">
              <header className="space-y-3">
                <h1 id="onboarding-task-title" className="text-balance text-3xl font-semibold tracking-tight">
                  What would you like to try first?
                </h1>
                <p className="text-muted-foreground">
                  {mode === 'fresh-user'
                    ? 'Choose an example to open in chat after signup.'
                    : 'Choose an example to open in chat.'}{' '}
                  You can edit it before sending.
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
                      disabled={locked}
                      aria-pressed={task?.id === sample.id}
                      aria-label={sample.title}
                      onClick={() => {
                        cancelSelection();
                        setTask(sample);
                        if (mode === 'fresh-user') setStep('account');
                        else void handleSignedInCreate(sample);
                      }}
                    >
                      <span className="flex w-full items-center gap-3 text-left after:absolute after:inset-0">
                        <span
                          className="flex size-9 shrink-0 items-center justify-center rounded-xl bg-muted"
                          aria-hidden="true"
                        >
                          <TaskIcon id={sample.id} />
                        </span>
                        <span className="flex-1 whitespace-normal text-sm font-medium">{sample.title}</span>
                        {mode === 'new-workspace' && task?.id === sample.id ? (
                          <Spinner aria-hidden="true" />
                        ) : (
                          <ArrowRightIcon aria-hidden="true" />
                        )}
                      </span>
                    </Button>
                  </div>
                ))}
              </div>
              {(creating === 'workspace' || creating === 'saving') && (
                <p role="status" className="text-sm text-muted-foreground">
                  Getting your workspace ready…
                </p>
              )}
              {createError && (
                <Alert variant="destructive">
                  <AlertDescription>{createError}</AlertDescription>
                </Alert>
              )}
              <div className="grid gap-2">
                <Button
                  variant="ghost"
                  disabled={locked}
                  onClick={() => {
                    cancelSelection();
                    setStep('agent');
                  }}
                >
                  Set up an agent instead
                </Button>
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={locked}
                  onClick={() => {
                    cancelSelection();
                    setStep('tools');
                  }}
                >
                  <ArrowLeftIcon aria-hidden="true" />
                  Back
                </Button>
              </div>
            </section>
          )}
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
                    ? `${workAreas.length} selected — we’ll rank starter agents and recommendations around your picks.`
                    : 'Pick as many areas as fit your role. Each comes with its own starter agents and workflows.'}
                </p>
              </header>
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
                {onboardingWorkAreas.map(area => {
                  const selected = workAreas.includes(area.id);
                  const visual = workAreaVisuals[area.id];
                  return (
                    <Label key={area.id}>
                      <span className="sr-only">
                        <Checkbox checked={selected} onCheckedChange={() => toggleWorkArea(area.id)} />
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
                  );
                })}
              </div>
              <div className="mx-auto flex w-full max-w-xs flex-col gap-2.5 pt-2 sm:flex-row-reverse sm:[&>button]:flex-1">
                <Button type="button" size="lg" shape="pill" onClick={() => setStep('tools')}>
                  {workAreas.length > 0 ? `Next (${workAreas.length} selected)` : 'Next'}
                  <ArrowRightIcon aria-hidden="true" />
                </Button>
                {mode === 'fresh-user' && (
                  <Button type="button" variant="secondary" size="lg" shape="pill" onClick={() => setStep('welcome')}>
                    <ArrowLeftIcon aria-hidden="true" />
                    Back
                  </Button>
                )}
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
                <div className="relative grid max-h-96 grid-cols-2 gap-3 overflow-y-auto p-1 sm:grid-cols-3 [@media(max-height:740px)]:max-h-64">
                  {filteredTools.map(tool => {
                    const selected = tools.includes(tool.id);
                    return (
                      <Label key={tool.id}>
                        <span className="sr-only">
                          <Checkbox checked={selected} onCheckedChange={() => toggleTool(tool.id)} />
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
                    );
                  })}
                </div>
              )}
              <div className="mx-auto flex w-full max-w-xs flex-col gap-2.5 pt-2 sm:flex-row-reverse sm:[&>button]:flex-1">
                <Button type="button" size="lg" shape="pill" onClick={() => setStep(offerTasks ? 'task' : 'agent')}>
                  {tools.length > 0 ? `Next (${tools.length} selected)` : 'Next'}
                  <ArrowRightIcon aria-hidden="true" />
                </Button>
                <Button type="button" variant="secondary" size="lg" shape="pill" onClick={() => setStep('work')}>
                  <ArrowLeftIcon aria-hidden="true" />
                  Back
                </Button>
              </div>
            </section>
          )}

          {step === 'agent' && (
            <section aria-labelledby="onboarding-agent-title" className="w-full max-w-4xl space-y-10">
              <div className="mx-auto w-full max-w-md space-y-6">
                <header className="flex flex-col items-center gap-4 text-center">
                  <MonsterAvatar config={avatarConfig} size={96} label={agentName || 'First agent'} />
                  <div className="space-y-1.5">
                    <h1 id="onboarding-agent-title" className="text-3xl font-semibold tracking-tight">
                      Create your first agent
                    </h1>
                    <p className="text-sm text-muted-foreground">
                      Customize it here or pick a suggestion below. We’ll have it up and running in{' '}
                      {workspaceName.trim() || 'your workspace'}.
                    </p>
                  </div>
                </header>

                <div className="space-y-3">
                  <div
                    className="flex flex-wrap items-center justify-center gap-2"
                    role="group"
                    aria-label="Agent color"
                  >
                    {colorChoices.map(color => {
                      const selected = avatarConfig.color === color;
                      return (
                        <Label key={color}>
                          <span className="sr-only">
                            <Checkbox
                              aria-label={`Color ${color}`}
                              checked={selected}
                              onCheckedChange={() => setAvatarConfig(current => ({ ...current, color }))}
                            />
                          </span>
                          <span
                            className={
                              selected
                                ? 'flex size-9 cursor-pointer items-center justify-center rounded-full border border-foreground bg-accent/60 ring-2 ring-foreground/20 transition-colors'
                                : 'flex size-9 cursor-pointer items-center justify-center rounded-full border border-border bg-card transition-colors hover:border-foreground/30'
                            }
                          >
                            <MonsterAvatar config={{ ...avatarConfig, color }} size={24} animated={false} />
                          </span>
                        </Label>
                      );
                    })}
                  </div>
                  <div
                    className="flex flex-wrap items-center justify-center gap-2"
                    role="group"
                    aria-label="Agent shape"
                  >
                    {bodyChoices.map(body => {
                      const selected = avatarConfig.body === body;
                      return (
                        <Label key={body}>
                          <span className="sr-only">
                            <Checkbox
                              aria-label={`Shape ${body}`}
                              checked={selected}
                              onCheckedChange={() => setAvatarConfig(current => ({ ...current, body }))}
                            />
                          </span>
                          <span
                            className={
                              selected
                                ? 'flex size-10 cursor-pointer items-center justify-center rounded-xl border border-foreground bg-accent/60 ring-1 ring-foreground transition-colors'
                                : 'flex size-10 cursor-pointer items-center justify-center rounded-xl border border-border bg-card transition-colors hover:border-foreground/30'
                            }
                          >
                            <MonsterAvatar config={{ ...avatarConfig, body }} size={26} animated={false} />
                          </span>
                        </Label>
                      );
                    })}
                  </div>
                </div>

                <form
                  noValidate
                  className="space-y-4"
                  onSubmit={event => {
                    event.preventDefault();
                    setAgentSubmitted(true);
                    if (!agentName.trim() || !agentInstructions.trim()) return;
                    if (mode === 'fresh-user') setStep('account');
                    else void handleSignedInCreate();
                  }}
                >
                  <Field
                    label="Agent name"
                    id="onboarding-agent-name"
                    required
                    error={agentNameInvalid ? 'Enter a name for your first agent.' : undefined}
                  >
                    <Input
                      id="onboarding-agent-name"
                      name="agent-name"
                      scale="lg"
                      placeholder="Chief of Staff"
                      maxLength={120}
                      required
                      disabled={busy}
                      value={agentName}
                      aria-invalid={agentNameInvalid}
                      onChange={event => {
                        setAgentTouched(true);
                        setAgentName(event.target.value);
                      }}
                    />
                  </Field>

                  <Field
                    label="What should this agent help with?"
                    id="onboarding-agent-instructions"
                    required
                    error={agentInstructionsInvalid ? 'Describe what you want this agent to do.' : undefined}
                  >
                    <Textarea
                      id="onboarding-agent-instructions"
                      name="agent-instructions"
                      rows={3}
                      maxLength={4000}
                      required
                      disabled={busy}
                      value={agentInstructions}
                      aria-invalid={agentInstructionsInvalid}
                      onChange={event => {
                        setAgentTouched(true);
                        setAgentInstructions(event.target.value);
                      }}
                    />
                  </Field>

                  {createError && (
                    <Alert variant="destructive">
                      <AlertTitle>Workspace setup needs attention</AlertTitle>
                      <AlertDescription>{createError}</AlertDescription>
                    </Alert>
                  )}

                  <div className="mx-auto flex w-full max-w-xs flex-col gap-2.5 pt-2">
                    <Button type="submit" size="lg" shape="pill" disabled={busy} aria-busy={busy}>
                      {busy ? <Spinner aria-hidden="true" /> : <SparklesIcon aria-hidden="true" />}
                      {creating === 'workspace'
                        ? 'Getting your workspace ready…'
                        : creating === 'agent'
                          ? 'Launching your first agent…'
                          : mode === 'fresh-user'
                            ? 'Get started'
                            : 'Launch agent'}
                    </Button>
                    <Button
                      type="button"
                      variant="secondary"
                      size="lg"
                      shape="pill"
                      disabled={locked}
                      onClick={() => {
                        cancelSelection();
                        setStep(offerTasks ? 'task' : 'tools');
                      }}
                    >
                      <ArrowLeftIcon aria-hidden="true" />
                      Back
                    </Button>
                  </div>
                </form>
              </div>

              <div className="space-y-4 border-t border-border pt-8">
                <div className="flex items-center justify-between">
                  <h2 className="text-sm font-medium text-muted-foreground">Suggestions</h2>
                  {(workAreas.length > 0 || tools.length > 0) && (
                    <Badge variant="outline">Tailored to your answers</Badge>
                  )}
                </div>
                <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
                  {rankedTemplates.slice(0, 6).map(template => {
                    const selected = selectedTemplateId === template.id;
                    return (
                      <Label key={template.id}>
                        <span className="sr-only">
                          <Checkbox
                            checked={selected}
                            disabled={busy}
                            onCheckedChange={() => applyTemplate(template)}
                          />
                        </span>
                        <div
                          className={
                            selected
                              ? 'group flex h-full w-full -translate-y-0.5 cursor-pointer items-start gap-3.5 rounded-2xl border border-primary bg-primary/5 p-4 text-left shadow-sm ring-2 ring-primary/25 transition-all duration-200'
                              : 'group flex h-full w-full cursor-pointer items-start gap-3.5 rounded-2xl border border-border bg-card p-4 text-left shadow-xs transition-all duration-200 hover:-translate-y-0.5 hover:border-foreground/25 hover:shadow-md'
                          }
                        >
                          <div className="shrink-0 pt-0.5 transition-transform duration-200 group-hover:scale-105">
                            <MonsterAvatar agentId={template.id} size={48} animated={false} />
                          </div>
                          <div className="min-w-0 flex-1 space-y-1">
                            <div className="flex items-center justify-between gap-2">
                              <p className="truncate text-sm font-semibold text-foreground">{template.name}</p>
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
                            <p className="line-clamp-3 text-xs leading-relaxed text-muted-foreground">
                              {template.description}
                            </p>
                          </div>
                        </div>
                      </Label>
                    );
                  })}
                </div>
              </div>
            </section>
          )}

          {step === 'account' && mode === 'fresh-user' && (
            <section
              aria-labelledby="onboarding-account-title"
              className="w-full max-w-md space-y-6 [@media(max-height:740px)]:space-y-3"
            >
              <header className="space-y-2 text-center">
                <h1 id="onboarding-account-title" className="text-2xl font-medium tracking-tight">
                  Create your account
                </h1>
                <p className="text-sm text-muted-foreground">
                  {task
                    ? 'Your example will open in chat. Nothing is sent automatically.'
                    : `Sign in to launch ${workspaceName.trim()} with ${agentName.trim()} ready to go.`}
                </p>
              </header>
              <div className="flex items-center gap-3 rounded-xl border bg-card p-3">
                {task ? (
                  <SparklesIcon aria-hidden="true" />
                ) : (
                  <MonsterAvatar config={avatarConfig} size={44} animated={false} />
                )}
                <div className="min-w-0 flex-1">
                  <p className="truncate text-sm font-medium text-foreground">{workspaceName.trim()}</p>
                  <p className="text-xs text-muted-foreground">{task?.title ?? `First agent: ${agentName.trim()}`}</p>
                </div>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  disabled={authPending}
                  onClick={() => setStep(task ? 'task' : 'agent')}
                >
                  Edit
                </Button>
              </div>
              <SignInAvailable>
                <AuthForm
                  workspace={workspaceDraft}
                  withName
                  providersFirst
                  submitLabel="Create workspace with email"
                  passwordLabel="Create workspace"
                  linkLabel="Email me a sign-in link instead"
                  googleLabel="Continue with Google"
                  pending={authPending}
                  onPendingChange={setAuthPending}
                />
              </SignInAvailable>
              <p className="text-center text-sm text-muted-foreground">
                Already have an account?{' '}
                <span className="font-medium text-foreground underline underline-offset-4">
                  <Link to="/login" search={{ redirect: '/' }}>
                    Log in
                  </Link>
                </span>
              </p>
            </section>
          )}
        </main>
      </div>
    </PublicAuthQueryProvider>
  );
}
