import { useCallback, useEffect, useImperativeHandle, useMemo, useRef, useState, type Ref } from 'react';
import { createPortal } from 'react-dom';
import { ArrowRightIcon, CheckIcon, ChevronDownIcon, ExternalLinkIcon } from '@tulipfarm/icons';
import { EntityAvatar } from '@tulipfarm/sprout/avatar';
import { Button } from '@tulipfarm/sprout/button';
import { Field } from '@tulipfarm/sprout/field';
import { Input } from '@tulipfarm/sprout/input';
import { Kbd } from '@tulipfarm/sprout/kbd';
import { Label } from '@tulipfarm/sprout/label';
import { Spinner } from '@tulipfarm/sprout/spinner';
import { ToolActivity } from '@tulipfarm/sprout/tool-activity';
import { saveOnboardingDetailsSchema } from '@tulipfarm/workspaces/onboarding-contracts';
import { emptyOnboardingProfile } from '@tulipfarm/workspaces/onboarding-interview';
import { z } from 'zod';
import { apiOrigin } from '@/lib/auth';
import { cachedVisitor, guideVisitor } from '@/features/auth/guide-visitor';
import { AuthForm, SignInAvailable } from '@/features/auth/form';
import { useQuestionDockEntry } from '@/features/chat/pending-question';
import {
  isActivelyTypingInComposer,
  useQuestionAutoFocus,
  useQuestionKeyboardShortcuts,
} from '@/features/chat/question-dock-keyboard';
import {
  helloChatMessages,
  helloChatProfile,
  helloKnowledgePreviewSchema,
  persistHelloForSignup,
  type HelloChatState,
  type HelloKnowledgePreview,
} from '@/features/hello/hello-storage';
import { newOnboardingToken, saveOnboarding } from '@/lib/onboarding';

const accountType = 'business';

const businessLookupResponseSchema = z.object({
  found: z.boolean(),
  business: z
    .object({
      name: z.string(),
      website: z.string(),
      domain: z.string(),
      summary: z.string(),
      favicon: z.string().optional(),
      source: z.enum(['website', 'search']),
    })
    .nullable(),
});

export type MatchedBusiness = NonNullable<z.infer<typeof businessLookupResponseSchema>['business']>;

function browserLocale() {
  const language = navigator.language?.trim();
  const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone?.trim();
  return {
    ...(language && /^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})*$/.test(language) ? { language } : {}),
    ...(timeZone && /^[A-Za-z_]+(\/[A-Za-z0-9_+-]+){0,2}$/.test(timeZone) ? { timeZone } : {}),
  };
}

function looksLikeUrlOrDomain(raw: string) {
  const trimmed = raw.trim();
  if (!trimmed || /\s/.test(trimmed)) return false;
  if (/^https?:\/\//i.test(trimmed)) return true;
  return /^[a-z0-9-]+(\.[a-z0-9-]+)+(\/.*)?$/i.test(trimmed);
}

async function lookupBusiness(
  query: string,
  getVisitor: () => Promise<string | null>,
): Promise<MatchedBusiness | null> {
  const visitor = await getVisitor();
  if (!visitor) return null;
  const trimmed = query.trim();
  const isSite = looksLikeUrlOrDomain(trimmed);
  const response = await fetch(`${apiOrigin}/v1/public/guide/business`, {
    method: 'POST',
    credentials: 'omit',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${visitor}` },
    body: JSON.stringify({
      name: trimmed,
      ...(isSite ? { website: trimmed } : {}),
      ...browserLocale(),
    }),
    signal: AbortSignal.timeout(18_000),
  });
  if (!response.ok) return null;
  const parsed = businessLookupResponseSchema.safeParse(await response.json());
  return parsed.success && parsed.data.found ? parsed.data.business : null;
}

export async function fetchKnowledgePreview(
  input: { name: string; website: string; task: string },
  getVisitor: () => Promise<string | null>,
): Promise<HelloKnowledgePreview | null> {
  const visitor = await getVisitor();
  if (!visitor) return null;
  const response = await fetch(`${apiOrigin}/v1/public/guide/knowledge`, {
    method: 'POST',
    credentials: 'omit',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${visitor}` },
    body: JSON.stringify({
      name: input.name,
      website: input.website,
      ...(input.task.trim() ? { task: input.task.trim().slice(0, 600) } : {}),
      ...browserLocale(),
    }),
    signal: AbortSignal.timeout(38_000),
  });
  if (!response.ok) return null;
  const parsed = helloKnowledgePreviewSchema.safeParse(await response.json());
  return parsed.success ? parsed.data : null;
}

const skipReplyPattern =
  /^(?:skip|no website|no site|none|nope|i don'?t have(?: a)?(?: website| site| one)?|don'?t have(?: a)?(?: website| site| one)?|later|not now|pass)$/i;
const confirmYesPattern = /^(?:yes|yep|yeah|yup|correct|right|that'?s mine|mine|confirm|ok|okay|looks right|haan|ha)$/i;
const confirmNoPattern = /^(?:no|nope|not mine|wrong|different|nahi|try again)$/i;
const followUpChatPattern =
  /\?$|^(?:how|what|why|when|where|who|can|could|do|does|did|is|are|will|would|should|tell me|explain|show me)\b|\b(?:sign ?up|register|create (?:my |an? )?(?:account|workspace)|connect(?: my)?|integrate|hook up|turn it on|activate|also|instead|add |remove |change |switch |slack|gmail|calendar|github|jira|confluence|trello|sheets|drive|docs|notion|inbox|workflow|agent|approval|pricing|cost|free|security|privacy)\b/i;

export type HelloBusinessCardHandle = {
  tryHandleChatSubmit: (text: string) => boolean;
};

function clipWorkspaceName(value: string | undefined) {
  const trimmed = (value ?? '').trim().slice(0, 80).trim();
  return trimmed || undefined;
}

function sanitizeProfile(profile: HelloChatState['profile']): HelloChatState['profile'] {
  const clip = (value: string | null, max: number) => {
    const trimmed = value?.trim().slice(0, max).trim() ?? '';
    return trimmed || null;
  };
  return {
    ...profile,
    about: clip(profile.about, 300),
    site: clip(profile.site, 600),
    goal: profile.goal ? { id: profile.goal.id, text: clip(profile.goal.text, 300) } : null,
    answers: profile.answers
      .map(entry => ({
        question: entry.question.trim().slice(0, 300).trim(),
        answer: entry.answer.trim().slice(0, 300).trim(),
      }))
      .filter(entry => entry.question && entry.answer)
      .slice(0, 4),
    agentRequests: profile.agentRequests
      .map(entry => entry.trim().slice(0, 300).trim())
      .filter(Boolean)
      .slice(0, 3),
  };
}

export function HelloBusinessCard({
  ref,
  getChallengeToken,
  onConfirmBusiness,
  onSkip,
  onOpenAccount,
}: {
  ref?: Ref<HelloBusinessCardHandle>;
  getChallengeToken: () => Promise<string | null>;
  onConfirmBusiness: (business: MatchedBusiness) => void;
  onSkip: () => void;
  onOpenAccount: (workspaceName?: string) => void;
}) {
  const [step, setStep] = useState<'input' | 'lookup' | 'confirm' | 'not-found'>('input');
  const [query, setQuery] = useState('');
  const [submitted, setSubmitted] = useState(false);
  const [matched, setMatched] = useState<MatchedBusiness | null>(null);
  const panelRef = useRef<HTMLElement>(null);
  const confirmButtonRef = useRef<HTMLButtonElement>(null);

  const dockPrompt =
    step === 'confirm' && matched
      ? `Is ${matched.name} your business?`
      : step === 'lookup'
        ? looksLikeUrlOrDomain(query)
          ? `Reading ${query.trim().replace(/^https?:\/\//i, '')}`
          : `Looking up ${query.trim()}`
        : step === 'not-found'
          ? 'Try another website or continue'
          : 'What’s your website or business name?';

  const dock = useQuestionDockEntry(true, { id: 'hello-business', prompt: dockPrompt });
  const visible = Boolean(dock?.active && !dock.collapsed);

  const resolveVisitor = useCallback(async () => {
    const existing = cachedVisitor();
    if (existing) return existing;
    try {
      const token = await getChallengeToken();
      return await guideVisitor(token);
    } catch {
      return null;
    }
  }, [getChallengeToken]);

  const runLookup = useCallback(
    async (overrideQuery?: string) => {
      const trimmed = (overrideQuery ?? query).trim();
      if (!trimmed) {
        setSubmitted(true);
        return;
      }
      if (overrideQuery !== undefined) {
        setQuery(trimmed);
        setSubmitted(false);
      }
      setStep('lookup');
      setMatched(null);
      try {
        const found = await lookupBusiness(trimmed, resolveVisitor);
        if (found) {
          setMatched(found);
          setStep('confirm');
          return;
        }
        setStep('not-found');
      } catch {
        setStep('not-found');
      }
    },
    [query, resolveVisitor],
  );

  const expandDock = dock?.expand;

  useImperativeHandle(
    ref,
    () => ({
      tryHandleChatSubmit: (rawText: string) => {
        const trimmed = rawText.trim();
        if (!trimmed) return false;
        if (skipReplyPattern.test(trimmed)) {
          onSkip();
          return true;
        }
        if (step === 'lookup') {
          return false;
        }
        if (step === 'confirm' && matched) {
          if (confirmYesPattern.test(trimmed)) {
            onConfirmBusiness(matched);
            return true;
          }
          if (confirmNoPattern.test(trimmed)) {
            expandDock?.();
            setStep('input');
            return true;
          }
        }
        const isUrl = looksLikeUrlOrDomain(trimmed);
        if (!isUrl) {
          const words = trimmed.split(/\s+/);
          if (trimmed.length > 80 || words.length > 7 || followUpChatPattern.test(trimmed)) {
            return false;
          }
        }
        expandDock?.();
        void runLookup(trimmed);
        return true;
      },
    }),
    [expandDock, matched, onConfirmBusiness, onSkip, runLookup, step],
  );

  useQuestionAutoFocus(panelRef, visible && step === 'input', dock?.focusRequest ?? 0, step);

  useEffect(() => {
    if (!visible || step !== 'confirm') return;
    if ((dock?.focusRequest ?? 0) === 0 && isActivelyTypingInComposer()) return;
    const frame = requestAnimationFrame(() => confirmButtonRef.current?.focus({ preventScroll: true }));
    return () => cancelAnimationFrame(frame);
  }, [visible, step, dock?.focusRequest]);

  useQuestionKeyboardShortcuts(visible && step !== 'lookup', {
    containerRef: panelRef,
    optionIds:
      step === 'confirm'
        ? ['confirm', 'retry', 'skip']
        : step === 'not-found'
          ? ['retry', 'skip', 'account']
          : undefined,
    onSelectOption:
      step === 'confirm' && matched
        ? option => {
            if (option === 'confirm') onConfirmBusiness(matched);
            else if (option === 'retry') setStep('input');
            else if (option === 'skip') onSkip();
          }
        : step === 'not-found'
          ? option => {
              if (option === 'retry') setStep('input');
              else if (option === 'skip') onSkip();
              else if (option === 'account')
                onOpenAccount(looksLikeUrlOrDomain(query) ? undefined : clipWorkspaceName(query));
            }
          : undefined,
    onCollapse: dock?.collapse,
  });

  const panel =
    step === 'lookup' ? (
      <section
        ref={panelRef}
        aria-label="Looking up website"
        className="question-panel question-panel-docked flex items-center justify-between gap-2 rounded-xl border border-border bg-card px-3.5 py-2.5 text-card-foreground shadow-sm"
      >
        <ToolActivity
          variant="transcript"
          items={[]}
          active
          activityLabel={
            looksLikeUrlOrDomain(query)
              ? `Reading ${query.trim().replace(/^https?:\/\//i, '')}`
              : `Looking up ${query.trim()}`
          }
        />
        <Button type="button" variant="ghost" size="sm" onClick={onSkip}>
          Skip
        </Button>
      </section>
    ) : (
      <section
        ref={panelRef}
        aria-label={dockPrompt}
        className="question-panel question-panel-docked space-y-2.5 rounded-xl border border-border bg-card px-3.5 py-2.5 text-card-foreground shadow-sm"
      >
        <div className="flex items-center justify-between gap-2">
          {step === 'input' ? (
            <Label htmlFor="hello-business-query">What’s your website or business name?</Label>
          ) : (
            <span className="text-xs font-medium text-muted-foreground">{dockPrompt}</span>
          )}
          {dock && (
            <Button
              type="button"
              size="icon-sm"
              variant="ghost"
              aria-label="Minimize question"
              title="Minimize (Esc)"
              onClick={dock.collapse}
            >
              <ChevronDownIcon size="sm" aria-hidden="true" />
            </Button>
          )}
        </div>

        {step === 'input' && (
          <form
            aria-label="Website or business name"
            className="space-y-2.5"
            onSubmit={event => {
              event.preventDefault();
              if (!query.trim()) {
                setSubmitted(true);
                return;
              }
              void runLookup();
            }}
          >
            <p className="text-xs text-muted-foreground">
              I’ll look it up and tailor an example for you — no sign-up needed.
            </p>
            <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
              <div className="min-w-0 flex-1">
                <Input
                  id="hello-business-query"
                  type="text"
                  name="business-query"
                  scale="md"
                  autoComplete="organization"
                  autoCapitalize="none"
                  spellCheck={false}
                  placeholder="acme.com or Acme Studio"
                  maxLength={200}
                  value={query}
                  onChange={event => {
                    setQuery(event.target.value);
                    if (submitted) setSubmitted(false);
                  }}
                />
              </div>
              <Button type="submit" size="md">
                Continue
                <ArrowRightIcon size="sm" aria-hidden="true" />
              </Button>
            </div>
            <div className="flex items-center justify-between gap-2">
              {submitted && !query.trim() ? (
                <p className="text-xs text-destructive">Enter a website URL or business name.</p>
              ) : (
                <span className="hidden items-center gap-2 text-xs text-muted-foreground sm:inline-flex">
                  <span className="inline-flex items-center gap-1">
                    <Kbd variant="outline">↵</Kbd>
                    <span>continue</span>
                  </span>
                  <span className="inline-flex items-center gap-1">
                    <Kbd variant="outline">Esc</Kbd>
                    <span>hide</span>
                  </span>
                </span>
              )}
              <Button type="button" variant="ghost" size="sm" onClick={onSkip}>
                No website — skip
              </Button>
            </div>
          </form>
        )}

        {step === 'confirm' && matched && (
          <div className="space-y-3">
            <div className="flex items-start gap-3">
              <EntityAvatar
                seed={matched.domain}
                name={matched.name}
                image={matched.favicon ?? null}
                size="sm"
                shape="square"
              />
              <div className="min-w-0 flex-1 space-y-1">
                <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                  <p className="truncate text-sm font-medium text-foreground">{matched.name}</p>
                  <a
                    href={matched.website}
                    target="_blank"
                    rel="noreferrer"
                    className="inline-flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground"
                  >
                    <span className="truncate">{matched.domain}</span>
                    <ExternalLinkIcon size="xs" aria-hidden="true" />
                  </a>
                </div>
                {matched.summary && <p className="line-clamp-2 text-sm text-muted-foreground">{matched.summary}</p>}
              </div>
            </div>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="hidden items-center gap-2 text-xs text-muted-foreground sm:inline-flex">
                <span className="inline-flex items-center gap-1">
                  <Kbd variant="outline">1–3</Kbd>
                  <span>choose</span>
                </span>
                <span className="inline-flex items-center gap-1">
                  <Kbd variant="outline">Esc</Kbd>
                  <span>hide</span>
                </span>
              </span>
              <div className="flex flex-wrap items-center gap-2">
                <Button type="button" variant="ghost" size="sm" onClick={onSkip}>
                  Skip
                </Button>
                <Button type="button" variant="outline" size="sm" onClick={() => setStep('input')}>
                  Not mine
                </Button>
                <Button ref={confirmButtonRef} type="button" size="sm" onClick={() => onConfirmBusiness(matched)}>
                  <CheckIcon size="sm" aria-hidden="true" />
                  Yes, that’s mine
                </Button>
              </div>
            </div>
          </div>
        )}

        {step === 'not-found' && (
          <div className="space-y-3">
            <p className="text-sm text-muted-foreground">
              Couldn’t find a public site for <span className="font-medium text-foreground">{query.trim()}</span>. Try a
              direct URL or keep chatting below.
            </p>
            <div className="flex flex-wrap items-center justify-end gap-2">
              <Button type="button" size="sm" variant="ghost" onClick={onSkip}>
                Keep chatting
              </Button>
              <Button type="button" size="sm" variant="outline" onClick={() => setStep('input')}>
                Try another URL
              </Button>
              <Button
                type="button"
                size="sm"
                onClick={() => onOpenAccount(looksLikeUrlOrDomain(query) ? undefined : clipWorkspaceName(query))}
              >
                Create account
                <ArrowRightIcon size="sm" aria-hidden="true" />
              </Button>
            </div>
          </div>
        )}
      </section>
    );

  if (dock) {
    return visible && dock.target ? createPortal(panel, dock.target) : null;
  }
  return panel;
}

export function HelloAccountCard({
  chat,
  initialWorkspaceName,
  focusNonce = 0,
}: {
  chat: HelloChatState;
  initialWorkspaceName?: string | undefined;
  focusNonce?: number;
}) {
  const defaultName = clipWorkspaceName(initialWorkspaceName || chat.companyName) ?? '';
  const [name, setName] = useState(defaultName);
  const [editingName, setEditingName] = useState(!defaultName);
  const [submitted, setSubmitted] = useState(false);
  const [validationError, setValidationError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const panelRef = useRef<HTMLElement>(null);

  const dockPrompt = name.trim() ? `Sign in to set up ${name.trim()}` : 'Sign in to create your workspace';
  const dock = useQuestionDockEntry(true, { id: 'hello-account', prompt: dockPrompt });
  const visible = Boolean(dock?.active && !dock.collapsed);
  const expandDock = dock?.expand;

  useEffect(() => {
    if (focusNonce > 0) expandDock?.();
  }, [focusNonce, expandDock]);

  useQuestionAutoFocus(panelRef, visible, (dock?.focusRequest ?? 0) + focusNonce, editingName ? 'edit' : 'view');
  useQuestionKeyboardShortcuts(visible, {
    containerRef: panelRef,
    onCollapse: dock?.collapse,
  });

  const saved = useRef<{ details: string; token: string; expiresAt: number | null } | null>(null);
  const chatRef = useRef(chat);
  chatRef.current = chat;

  const domain = useMemo(() => {
    if (!chat.profile.website) return null;
    try {
      return new URL(chat.profile.website).hostname.replace(/^www\./i, '');
    } catch {
      return null;
    }
  }, [chat.profile.website]);

  const enrichedProfile = useCallback(() => {
    return sanitizeProfile(helloChatProfile() ?? chatRef.current.profile ?? emptyOnboardingProfile);
  }, []);

  const validateWorkspace = useCallback(() => {
    setSubmitted(true);
    const parsed = saveOnboardingDetailsSchema.safeParse({
      name,
      accountType,
      messages: [],
      profile: enrichedProfile(),
    });
    if (parsed.success) {
      setValidationError(null);
      return true;
    }
    const issue = parsed.error.issues[0];
    setValidationError(issue?.message ?? 'Enter a valid workspace name to continue.');
    if (!name.trim() || issue?.path[0] === 'name') setEditingName(true);
    return false;
  }, [enrichedProfile, name]);

  const prepareWorkspace = useCallback(async () => {
    setSubmitted(true);
    persistHelloForSignup({ ...chatRef.current, companyName: name.trim() || chatRef.current.companyName });
    const messages = helloChatMessages();
    const profile = enrichedProfile();
    const parsed = saveOnboardingDetailsSchema.safeParse({
      name,
      accountType,
      messages,
      profile,
    });
    if (!parsed.success) {
      const message = parsed.error.issues[0]?.message ?? 'Enter a valid workspace name to continue.';
      setValidationError(message);
      if (!name.trim() || parsed.error.issues[0]?.path[0] === 'name') setEditingName(true);
      throw new Error(message);
    }
    setValidationError(null);
    const details = JSON.stringify(parsed.data);
    if (
      saved.current?.details !== details ||
      (saved.current.expiresAt !== null && saved.current.expiresAt <= Date.now())
    ) {
      saved.current = { details, token: newOnboardingToken(), expiresAt: null };
    }
    if (saved.current.expiresAt === null) {
      const draft = await saveOnboarding(saved.current.token, parsed.data);
      saved.current.expiresAt = Date.parse(draft.expiresAt);
    }
    return `/onboarding#token=${saved.current.token}`;
  }, [enrichedProfile, name]);

  const workspaceDraft = useMemo(
    () => ({ validate: validateWorkspace, prepare: prepareWorkspace }),
    [validateWorkspace, prepareWorkspace],
  );

  const panel = (
    <section
      ref={panelRef}
      aria-label={dockPrompt}
      className="question-panel question-panel-docked space-y-3 rounded-xl border border-border bg-card px-3.5 py-3 text-card-foreground shadow-sm"
    >
      <div className="flex items-center justify-between gap-2">
        <span className="text-xs font-medium text-muted-foreground">{dockPrompt}</span>
        {dock && (
          <Button
            type="button"
            size="icon-sm"
            variant="ghost"
            aria-label="Minimize sign-in"
            title="Minimize (Esc)"
            onClick={dock.collapse}
          >
            <ChevronDownIcon size="sm" aria-hidden="true" />
          </Button>
        )}
      </div>
      <SignInAvailable>
        <div className="space-y-3">
          {!editingName && name.trim() ? (
            <div className="space-y-1.5">
              <div className="flex items-center gap-3 rounded-lg border bg-muted/30 p-2.5">
                <EntityAvatar
                  seed={domain ?? name.trim()}
                  name={name.trim()}
                  image={chat.companyFavicon ?? null}
                  size="sm"
                  shape="square"
                />
                <div className="min-w-0 flex-1">
                  <p className="truncate text-sm font-medium text-foreground">{name.trim()}</p>
                  {domain && <p className="truncate text-xs text-muted-foreground">{domain}</p>}
                </div>
                <Button type="button" variant="ghost" size="sm" disabled={pending} onClick={() => setEditingName(true)}>
                  {pending && <Spinner aria-hidden="true" />}
                  Edit
                </Button>
              </div>
              {validationError && (
                <p role="alert" className="text-xs text-destructive">
                  {validationError}
                </p>
              )}
            </div>
          ) : (
            <Field
              id="hello-account-workspace-name"
              label="Workspace name"
              required
              error={validationError ?? (submitted && !name.trim() ? 'Enter a workspace name to continue.' : undefined)}
            >
              <div className="flex items-center gap-2">
                <div className="min-w-0 flex-1">
                  <Input
                    type="text"
                    name="workspace-name"
                    scale="md"
                    autoComplete="organization"
                    placeholder="Acme Studio"
                    maxLength={80}
                    disabled={pending}
                    value={name}
                    onChange={event => {
                      setName(event.target.value);
                      if (validationError) setValidationError(null);
                    }}
                    onKeyDown={event => {
                      if (event.key === 'Enter' && name.trim()) {
                        event.preventDefault();
                        setEditingName(false);
                      }
                    }}
                  />
                </div>
                {name.trim() && (
                  <Button
                    type="button"
                    variant="outline"
                    size="md"
                    disabled={pending}
                    onClick={() => setEditingName(false)}
                  >
                    Done
                  </Button>
                )}
              </div>
            </Field>
          )}
          <AuthForm
            workspace={workspaceDraft}
            withName
            providersFirst
            chooseMethodFirst
            submitLabel="Create workspace with email"
            passwordLabel="Create workspace"
            linkLabel="Email me a sign-in link instead"
            googleLabel="Continue with Google"
            pending={pending}
            onPendingChange={setPending}
          />
        </div>
      </SignInAvailable>
      <p className="text-xs text-muted-foreground">
        Your chat and business details carry over. Nothing connects until you allow it.
      </p>
    </section>
  );

  if (dock) {
    return visible && dock.target ? createPortal(panel, dock.target) : null;
  }
  return panel;
}

export const HelloSignupCard = HelloAccountCard;
