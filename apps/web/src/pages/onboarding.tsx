import { useCallback, useEffect, useRef, useState } from 'react';
import { Link, useNavigate, useRouterState } from '@tanstack/react-router';
import { emptyOnboardingProfile, onboardingTokenSchema } from '@tulipfarm/workspaces/onboarding-contracts';
import type { Workspace } from '@tulipfarm/workspaces/contracts';
import { Button } from '@tulipfarm/sprout/button';
import { StatePanel } from '@tulipfarm/sprout/state-panel';
import { AuthVerification } from '@/features/auth/verification';
import { PublicAuthQueryProvider } from '@/features/auth/public-query';
import { OnboardingChatHistory, OnboardingChatSetup } from '@/features/auth/onboarding-chat';
import { clearHelloChat } from '@/features/hello/hello-storage';
import { provisionFirstAgent, rememberPendingFirstAgent } from '@/features/onboarding/first-agent';
import { firstTaskFromHash, type FirstTask } from '@/features/onboarding/first-task';
import { clearOnboardingProgress, OnboardingQuestions, type OnboardingAnswers } from '@/features/onboarding/questions';
import { useWorkspaceChanges } from '@/features/workspaces/changes';
import {
  completeOnboarding,
  firstChatState,
  markOnboardingToContinue,
  resumeOnboarding,
  saveOnboardingPreferences,
  waitForWorkspace,
  retryProtection,
  protectionUnavailable,
} from '@/lib/onboarding';
import { getWorkspaceSetup, WorkspaceRequestError } from '@/lib/workspaces';

export function OnboardingChatPage() {
  return <OnboardingPage chat />;
}

export function OnboardingPage({ chat = false }: { chat?: boolean }) {
  const hash = useRouterState({ select: state => state.location.hash });
  const token = new URLSearchParams(hash.replace(/^#/, '')).get('token') ?? '';
  const task = chat ? undefined : firstTaskFromHash(hash);
  return <OnboardingResume key={`${chat}:${token}:${task?.id}`} token={token} chat={chat} task={task} />;
}

function OnboardingResume({ token, chat, task }: { token: string; chat: boolean; task: FirstTask | undefined }) {
  const destination = `${chat ? '/onboarding/chat' : '/onboarding'}#token=${token}${task ? `&task=${task.id}` : ''}`;
  const navigate = useNavigate();
  const changes = useWorkspaceChanges();
  const [draft, setDraft] = useState<Awaited<ReturnType<typeof resumeOnboarding>> | null>(null);
  const locationState = useRouterState({ select: state => state.location.state });
  const [created] = useState(locationState.createdWorkspace);
  const [workspace, setWorkspace] = useState<Workspace | null>(created?.workspace ?? null);
  const [answers, setAnswers] = useState<OnboardingAnswers | null>(null);
  const answersFailed = useRef(false);
  const guided =
    !chat &&
    !task &&
    !!draft &&
    !draft.details.operation &&
    !draft.details.profile &&
    draft.details.messages.length === 0;
  const [phase, setPhase] = useState<'loading' | 'ready' | 'creating' | 'error' | 'unavailable' | 'opening'>('loading');
  const [error, setError] = useState('');
  const [conflict, setConflict] = useState(false);
  const [challenge, setChallenge] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const inFlight = useRef<string | null>(null);
  const mounted = useRef(false);
  const activeToken = useRef(token);
  activeToken.current = token;
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const load = useCallback(async () => {
    setPhase('loading');
    setDraft(null);
    setWorkspace(created?.workspace ?? null);
    setConflict(false);
    setError('');
    setChallenge(null);
    setAttempt(value => value + 1);
    if (!onboardingTokenSchema.safeParse(token).success) {
      setError('This onboarding link is invalid. Start again.');
      setPhase('unavailable');
      return;
    }
    try {
      const saved = created?.draft ?? (await resumeOnboarding(token));
      if (!mounted.current || activeToken.current !== token) return;
      setDraft(saved);
      setPhase('ready');
    } catch (error) {
      if (!mounted.current || activeToken.current !== token) return;
      if (error instanceof WorkspaceRequestError && error.status === 401) {
        await navigate({ to: '/login', search: { redirect: destination }, replace: true });
        return;
      }
      setError(
        error instanceof WorkspaceRequestError ? error.message : 'Could not load your saved details. Please try again.',
      );
      setPhase(error instanceof WorkspaceRequestError && error.status === 404 ? 'unavailable' : 'error');
    }
  }, [token, destination, navigate, created]);
  useEffect(() => {
    void load();
  }, [load]);

  const open = useCallback(
    async (created: Workspace) => {
      if (!mounted.current || activeToken.current !== token) return;
      setPhase('opening');
      const firstAgent = draft?.details.profile?.firstAgent ?? null;
      if (
        !task &&
        !draft?.details.operation &&
        !firstAgent &&
        (draft?.details.profile || (draft?.details.messages.length ?? 0) > 0)
      )
        markOnboardingToContinue(created.id);
      try {
        await changes.changed();
        if (!mounted.current || activeToken.current !== token) return;
        if (draft?.details.operation) {
          const redirect = `/${created.slug}/operations/${draft.id}`;
          if (created.status === 'ready') await navigate({ href: redirect, replace: true });
          else
            await navigate({
              to: '/workspace-setups/$setupId',
              params: { setupId: created.id },
              search: { redirect },
              replace: true,
            });
          return;
        }
        const firstChat = !chat && !firstAgent && !task && !draft?.details.profile && !draft?.details.messages.length;
        const state = firstChat ? firstChatState(draft?.details.firstChatPrompt) : {};
        const ready =
          chat ||
          created.status === 'ready' ||
          ((task || firstAgent) &&
            (await waitForWorkspace(created.id, () => mounted.current && activeToken.current === token)));
        if (!mounted.current || activeToken.current !== token) return;
        if (ready) {
          if (firstAgent) {
            const provisioned = await provisionFirstAgent(created.id, firstAgent);
            if (!mounted.current || activeToken.current !== token) return;
            if (provisioned) {
              await navigate({
                to: '/$workspaceSlug/agents/$agentId',
                params: { workspaceSlug: created.slug, agentId: provisioned.agentId },
                replace: true,
              });
              return;
            }
          }
          await navigate({
            to: '/$workspaceSlug',
            params: { workspaceSlug: created.slug },
            search: task ? { prompt: task.prompt } : {},
            state,
            replace: true,
          });
        } else {
          if (firstAgent) rememberPendingFirstAgent(created.id, firstAgent);
          await navigate({
            to: '/workspace-setups/$setupId',
            params: { setupId: created.id },
            hash: task ? `task=${task.id}` : '',
            state,
            replace: true,
          });
        }
      } catch {
        if (!mounted.current || activeToken.current !== token) return;
        setError('Your workspace was created, but could not be opened. Try opening it again.');
        setPhase('error');
      }
    },
    [changes.changed, navigate, token, chat, draft, task],
  );

  const openAnswered = useCallback(
    async (target: Workspace, { workAreas, tools, task: sample }: OnboardingAnswers) => {
      if (!draft) return;
      const active = () => mounted.current && activeToken.current === token;
      setPhase('opening');
      try {
        await saveOnboardingPreferences(token, target.id, {
          ...emptyOnboardingProfile,
          workAreas,
          tools,
          sampleTask: true,
        });
      } catch (error) {
        if (!active()) return;
        if (error instanceof WorkspaceRequestError && error.status === 401) {
          await navigate({ to: '/login', search: { redirect: destination }, replace: true });
          return;
        }
        if (!answersFailed.current) {
          answersFailed.current = true;
          setError('Your workspace was created, but your answers were not saved. Try again.');
          setPhase('error');
          return;
        }
      }
      try {
        const ready =
          target.status === 'ready' || (await getWorkspaceSetup(target.id).catch(() => null))?.stage === 'ready';
        await changes.changed();
        if (!active()) return;
        clearOnboardingProgress(draft.id);
        const redirect = created?.redirect;
        const state = firstChatState(draft.details.firstChatPrompt ?? sample?.prompt);
        if (!ready)
          await navigate({
            to: '/workspace-setups/$setupId',
            params: { setupId: target.id },
            search: redirect ? { redirect } : {},
            state,
            replace: true,
          });
        else if (redirect) await navigate({ href: redirect, replace: true });
        else await navigate({ to: '/$workspaceSlug', params: { workspaceSlug: target.slug }, state, replace: true });
      } catch {
        if (!active()) return;
        setError('Your workspace was created, but could not be opened. Try opening it again.');
        setPhase('error');
      }
    },
    [changes.changed, created, destination, draft, navigate, token],
  );

  useEffect(() => {
    if (guided && answers && workspace && phase === 'ready') void openAnswered(workspace, answers);
  }, [guided, answers, workspace, phase, openAnswered]);

  const signIn = useCallback(() => {
    void navigate({ to: '/login', search: { redirect: destination }, replace: true });
  }, [navigate, destination]);

  useEffect(() => {
    if (phase !== 'ready' || !draft || workspace || challenge === null || inFlight.current === token) return;
    inFlight.current = token;
    setPhase('creating');
    void retryProtection(
      () => completeOnboarding(token, challenge),
      () => mounted.current && activeToken.current === token,
    )
      .then(async created => {
        if (!mounted.current || activeToken.current !== token) return;
        clearHelloChat();
        setWorkspace(created);
        if (chat || guided) setPhase('ready');
        else await open(created);
      })
      .catch(async error => {
        if (!mounted.current || activeToken.current !== token) return;
        if (error instanceof WorkspaceRequestError && error.status === 401) {
          await navigate({ to: '/login', search: { redirect: destination }, replace: true });
          return;
        }
        setError(
          protectionUnavailable(error)
            ? 'We couldn’t create your workspace right now. Your answers are still here. Try again.'
            : error instanceof WorkspaceRequestError && error.status === 429
              ? 'Too many workspace creation attempts. Please wait before trying again.'
              : error instanceof WorkspaceRequestError
                ? error.message
                : 'We could not confirm creation. Your saved details are safe. Try again.',
        );
        setConflict(error instanceof WorkspaceRequestError && error.status === 409);
        setPhase(error instanceof WorkspaceRequestError && error.status === 404 ? 'unavailable' : 'error');
        setChallenge(null);
        setAttempt(value => value + 1);
      })
      .finally(() => {
        if (inFlight.current === token) inFlight.current = null;
      });
  }, [phase, draft, workspace, challenge, token, open, navigate, chat, destination, guided]);

  const verification = draft && !workspace && phase !== 'unavailable' && (
    <div className="flex justify-center pb-8">
      <PublicAuthQueryProvider>
        <AuthVerification key={attempt} action="create_workspace" onToken={setChallenge} />
      </PublicAuthQueryProvider>
    </div>
  );
  if (guided && ['ready', 'creating', 'opening'].includes(phase))
    return (
      <OnboardingQuestions
        id={draft.id}
        offerTasks={!draft.details.firstChatPrompt && !created?.redirect}
        busy={answers !== null}
        verification={verification}
        onFinish={setAnswers}
      />
    );

  return (
    <main className={chat ? 'min-h-svh px-2 py-8 min-[360px]:px-6' : 'flex min-h-svh items-center justify-center px-2'}>
      <div className={chat ? 'mx-auto w-full max-w-2xl space-y-8' : 'w-full max-w-md'}>
        {chat && (
          <header className="space-y-3">
            <h1 className="text-2xl font-medium">Your TulipFarm guide</h1>
            <p className="text-sm text-muted-foreground">Continue your website chat and finish workspace setup here.</p>
          </header>
        )}
        {chat && draft && <OnboardingChatHistory draft={draft} />}
        {phase === 'error' ? (
          <StatePanel
            kind="error"
            heading={chat ? 'h2' : 'h1'}
            title={workspace ? 'Your workspace was created' : 'Onboarding needs attention'}
            description={error}
          >
            {conflict ? (
              <Button
                onClick={() => {
                  setConflict(false);
                  setPhase('ready');
                }}
              >
                Try again
              </Button>
            ) : (
              <Button
                onClick={() => {
                  if (workspace && !guided) void open(workspace);
                  else if (!draft) void load();
                  else setPhase('ready');
                }}
              >
                {workspace ? 'Open workspace' : 'Try again'}
              </Button>
            )}
          </StatePanel>
        ) : phase === 'unavailable' ? (
          <StatePanel
            kind="unavailable"
            heading={chat ? 'h2' : 'h1'}
            title="Start onboarding again"
            description={error}
          >
            <Button nativeButton={false} render={<Link to="/create-workspace" />}>
              Create a workspace
            </Button>
          </StatePanel>
        ) : chat && workspace && phase !== 'opening' ? (
          workspace.status === 'ready' ? (
            <StatePanel
              kind="success"
              title="Your workspace is ready"
              description={`Continue in ${workspace.name} to start your first task.`}
            >
              <Button onClick={() => void open(workspace)}>Open workspace</Button>
            </StatePanel>
          ) : (
            <OnboardingChatSetup workspace={workspace} onOpen={() => void open(workspace)} onSignIn={signIn} />
          )
        ) : (
          <StatePanel
            kind="loading"
            heading={chat ? 'h2' : 'h1'}
            title={
              phase === 'loading'
                ? 'Restoring your workspace details'
                : phase === 'opening'
                  ? draft?.details.profile?.firstAgent
                    ? `Starting ${draft.details.profile.firstAgent.name}`
                    : 'Opening your workspace'
                  : phase === 'ready'
                    ? 'Finish creating your workspace'
                    : 'Creating your workspace'
            }
            description={
              draft
                ? phase === 'ready'
                  ? `You are signed in. Complete verification to create ${draft.details.name}.`
                  : `We are setting up ${draft.details.name}.`
                : 'Your saved details will appear here.'
            }
          />
        )}
        {verification}
      </div>
    </main>
  );
}
