import { useEffect, useRef, useState } from 'react';
import { z } from 'zod';
import { Link, useNavigate, useRouterState } from '@tanstack/react-router';
import { Badge } from '@tulipfarm/sprout/badge';
import { Button } from '@tulipfarm/sprout/button';
import { Field } from '@tulipfarm/sprout/field';
import { Input } from '@tulipfarm/sprout/input';
import type { SaveOnboardingDetails } from '@tulipfarm/workspaces/onboarding-contracts';
import { accountExistsMessage, AuthForm, SignInAvailable } from '@/features/auth/form';
import { PublicAuthQueryProvider } from '@/features/auth/public-query';
import { ReferralWelcome } from '@/features/referrals/welcome';
import { AuthVerification } from '@/features/auth/verification';
import {
  completeOnboarding,
  firstChatState,
  newOnboardingToken,
  protectionUnavailable,
  retryProtection,
  saveOnboarding,
} from '@/lib/onboarding';
import { WorkspaceRequestError } from '@/lib/workspaces';

const signupKey = 'tulipfarm:signup';
const signupProgress = z.object({
  entry: z.string(),
  expiresAt: z.number(),
  step: z.enum(['name', 'account']),
  name: z.string().max(80),
});

function restoreSignup() {
  try {
    const saved = signupProgress.parse(JSON.parse(sessionStorage.getItem(signupKey) ?? 'null'));
    if (saved.entry === window.history.state?.__TSR_key && saved.expiresAt > Date.now()) return saved;
  } catch {
    return;
  }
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
  const fresh = mode === 'fresh-user';
  const [saved] = useState(() => (fresh ? restoreSignup() : undefined));
  const [step, setStep] = useState<z.infer<typeof signupProgress>['step']>(saved?.step ?? 'name');
  const [name, setName] = useState(saved?.name ?? '');
  const [submitted, setSubmitted] = useState(false);
  useEffect(() => {
    if (!fresh) return;
    const save = () => {
      try {
        sessionStorage.setItem(
          signupKey,
          JSON.stringify({
            entry: window.history.state?.__TSR_key,
            expiresAt: Date.now() + 30 * 60_000,
            step,
            name,
          }),
        );
      } catch {
        return;
      }
    };
    window.addEventListener('pagehide', save);
    return () => window.removeEventListener('pagehide', save);
  }, [fresh, step, name]);
  const [busy, setBusy] = useState(false);
  const [challenge, setChallenge] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [error, setError] = useState('');
  const submitting = useRef(false);
  const [locked, setLocked] = useState(false);
  const creation = useRef<ReturnType<typeof createWorkspace> | null>(null);
  useEffect(
    () => () => {
      creation.current = null;
    },
    [],
  );
  const draft = useRef<{ payload: string; token: string; saved?: { id: string; expiresAt: string } } | null>(null);
  const returnError = fresh ? new URLSearchParams(window.location.search).get('error') : null;

  async function prepare() {
    const details: SaveOnboardingDetails = {
      name: name.trim(),
      accountType: 'business',
      messages: [],
      ...(initialPrompt ? { firstChatPrompt: initialPrompt } : {}),
    };
    const payload = JSON.stringify(details);
    if (
      draft.current?.payload !== payload ||
      (draft.current.saved && Date.parse(draft.current.saved.expiresAt) <= Date.now())
    ) {
      draft.current = { payload, token: newOnboardingToken() };
    }
    const current = draft.current;
    current.saved ??= await saveOnboarding(current.token, details);
    return { token: current.token, id: current.saved.id };
  }

  async function createWorkspace(verification: string) {
    return retryProtection(
      async () => {
        const saved = await prepare();
        const workspace = await completeOnboarding(saved.token, verification);
        return { ...saved, workspace };
      },
      (): boolean => creation.current !== null,
    );
  }

  function start() {
    setSubmitted(true);
    if (!name.trim() || submitting.current) return;
    if (fresh) {
      setStep('account');
      return;
    }
    if (!creation.current) {
      if (challenge === null) return;
      setError('');
      const pending = createWorkspace(challenge);
      creation.current = pending;
      void pending.then(
        () => onWorkspaceCreated?.().catch(() => {}),
        cause => {
          if (creation.current !== pending) return;
          creation.current = null;
          submitting.current = false;
          setBusy(false);
          setChallenge(null);
          setAttempt(value => value + 1);
          if (cause instanceof WorkspaceRequestError && cause.status === 401) {
            void navigate({ to: '/login', search: { redirect: destination }, replace: true });
            return;
          }
          if (
            draft.current?.saved &&
            !protectionUnavailable(cause) &&
            (!(cause instanceof WorkspaceRequestError) || cause.status >= 500 || cause.status === 408)
          )
            setLocked(true);
          setError(
            protectionUnavailable(cause)
              ? 'We couldn’t create your workspace right now. Your answers are still here. Try again.'
              : cause instanceof WorkspaceRequestError && cause.status === 429
                ? 'Too many workspace creation attempts. Please wait before trying again.'
                : cause instanceof WorkspaceRequestError
                  ? cause.message
                  : 'We could not finish creating your workspace. Your answers are still here. Try again.',
          );
        },
      );
    }
    void openWorkspace();
  }

  async function openWorkspace() {
    const pending = creation.current;
    if (!pending) return;
    submitting.current = true;
    setBusy(true);
    setError('');
    try {
      const { workspace } = await pending;
      if (creation.current !== pending) return;
      const state = firstChatState(initialPrompt);
      if (workspace.status !== 'ready') {
        await navigate({
          to: '/workspace-setups/$setupId',
          params: { setupId: workspace.id },
          search: redirectAfter ? { redirect: redirectAfter } : {},
          state,
          replace: true,
        });
      } else if (redirectAfter) {
        await navigate({ href: redirectAfter, replace: true });
      } else {
        await navigate({ to: '/$workspaceSlug', params: { workspaceSlug: workspace.slug }, state, replace: true });
      }
    } catch (cause) {
      if (creation.current !== pending) return;
      if (cause instanceof WorkspaceRequestError && cause.status === 401) {
        await navigate({ to: '/login', search: { redirect: destination }, replace: true });
        return;
      }
      setError(
        cause instanceof WorkspaceRequestError
          ? cause.message
          : 'Your workspace was created, but could not be opened. Try opening it again.',
      );
      setBusy(false);
      submitting.current = false;
    }
  }

  return (
    <PublicAuthQueryProvider>
      <div className="workspace-viewport flex h-dvh flex-col overflow-y-auto bg-background text-foreground">
        <header className="flex flex-wrap items-center justify-between gap-2 px-4 py-5 sm:px-10 [@media(max-height:740px)]:py-2">
          <div className="flex items-center gap-3">
            <img src="/logo-ink.svg" alt="TulipFarm" className="h-7 dark:hidden" />
            <img src="/logo-white.svg" alt="TulipFarm" className="hidden h-7 dark:block" />
            {fresh && <Badge variant="outline">Step {step === 'name' ? 1 : 2}</Badge>}
          </div>
          <nav aria-label="Onboarding navigation">
            {fresh ? (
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
        <main className="mx-auto flex w-full max-w-lg flex-1 flex-col justify-center gap-5 px-4 pb-16 [@media(max-height:740px)]:gap-3 [@media(max-height:740px)]:pb-3">
          {step === 'name' && (
            <>
              <h1 className="text-3xl font-semibold tracking-tight">
                {fresh ? 'Name your workspace' : 'Set up your new workspace'}
              </h1>
              <p className="text-muted-foreground">
                {initialPrompt
                  ? 'Your message will be ready to edit before you send it.'
                  : 'You can use your name or your team’s name.'}
              </p>
              {fresh && <ReferralWelcome />}
              {returnError !== null && (
                <p role="alert">
                  {returnError === 'ACCOUNT_EXISTS'
                    ? accountExistsMessage
                    : 'Sign-in did not finish. Please try again.'}
                </p>
              )}
              <form
                noValidate
                className="grid gap-5"
                onSubmit={event => {
                  event.preventDefault();
                  start();
                }}
              >
                <Field
                  label="Workspace name"
                  id="guided-workspace-name"
                  required
                  error={submitted && !name.trim() ? 'Enter a workspace name.' : undefined}
                >
                  <Input
                    id="guided-workspace-name"
                    name="workspace-name"
                    placeholder="Acme, Inc."
                    autoComplete="organization"
                    maxLength={80}
                    required
                    readOnly={locked || busy || !!creation.current}
                    value={name}
                    aria-invalid={submitted && !name.trim()}
                    onChange={event => setName(event.target.value)}
                  />
                </Field>
                {!fresh && <AuthVerification key={attempt} action="create_workspace" onToken={setChallenge} />}
                {error && <p role="alert">{error}</p>}
                <Button type="submit" size="lg" disabled={busy || (!fresh && challenge === null && !creation.current)}>
                  {fresh
                    ? 'Next'
                    : busy
                      ? 'Opening workspace…'
                      : creation.current
                        ? 'Open workspace'
                        : 'Create workspace'}
                </Button>
              </form>
            </>
          )}
          {step === 'account' && (
            <>
              <h1 className="text-2xl font-semibold tracking-tight">Create your account</h1>
              <div className="flex items-center justify-between gap-3 rounded-xl border p-3">
                <div className="min-w-0">
                  <p className="truncate font-medium">{name.trim()}</p>
                  {initialPrompt && <p className="truncate text-sm text-muted-foreground">{initialPrompt}</p>}
                </div>
                <Button variant="ghost" disabled={busy} onClick={() => setStep('name')}>
                  Edit
                </Button>
              </div>
              <SignInAvailable>
                <AuthForm
                  workspace={{
                    validate: () => Boolean(name.trim()),
                    prepare: async () => `/onboarding#token=${(await prepare()).token}`,
                  }}
                  withName
                  providersFirst
                  submitLabel="Create workspace with email"
                  passwordLabel="Create workspace"
                  linkLabel="Email me a sign-in link instead"
                  googleLabel="Continue with Google"
                  pending={busy}
                  onPendingChange={setBusy}
                />
              </SignInAvailable>
            </>
          )}
        </main>
      </div>
    </PublicAuthQueryProvider>
  );
}
