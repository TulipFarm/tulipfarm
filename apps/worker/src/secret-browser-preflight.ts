import type { AuthorizationTransaction } from '@tulipfarm/access';
import { browserSessionId, createBrowserHostClient, type BrowserHostClient } from '@tulipfarm/browser';
import {
  secretFieldRequiresNewValue,
  secretRequestInputSchema,
  type SecretRequestInput,
} from '@tulipfarm/secrets/contracts';
import { qualified } from '@tulipfarm/workspace-storage/runtime';

type BrowserHostTarget = Parameters<typeof createBrowserHostClient>[0];

const browserSetupInstruction =
  'A live browser panel is available and the member needs a new token or API key. Do NOT give manual instructions to open another tab. First call browser.act to open the provider token or API-key creation page in the live browser panel (for GitHub PATs, open https://github.com/settings/tokens/new?scopes=public_repo&description=TulipFarm). If sign-in is required, call browser.handoff with signIn set to the site host and stop your turn to wait for the member to sign in — do NOT call secrets.request in the same turn as a sign-in browser.handoff. Only once the member is signed in and ready to generate or paste the token, call secrets.request (with requireNew: true when replacing an existing failing or wrong-type token) to collect the new token safely.';

export function needsBrowserAssistedSetup(request: SecretRequestInput) {
  return request.fields.some(
    field => (field.kind === 'token' || field.kind === 'api-key') && field.placement?.kind !== 'browser',
  );
}

export function createSecretBrowserPreflight(deps: {
  resolveBrowserHost: () => BrowserHostTarget | null | undefined;
  createClient?: (host: BrowserHostTarget) => Pick<BrowserHostClient, 'state'>;
  hasMatchingSaved: (
    tx: AuthorizationTransaction,
    membershipId: string,
    conversationId: string,
    request: SecretRequestInput,
  ) => Promise<boolean>;
}) {
  const createClient = deps.createClient ?? createBrowserHostClient;
  return async (
    tx: AuthorizationTransaction,
    input: {
      workspaceId: string;
      conversationId: string;
      turnId: string;
      membershipId: string;
      request: unknown;
    },
  ): Promise<{ ok: true } | { ok: false; result: unknown }> => {
    const browserHost = deps.resolveBrowserHost();
    if (!browserHost) return { ok: true };
    const parsed = secretRequestInputSchema.safeParse(input.request);
    if (!parsed.success || !needsBrowserAssistedSetup(parsed.data)) return { ok: true };
    const prior = await tx.client.query(
      `SELECT 1 FROM ${qualified(tx.schema, 'tf_conversation_tool_calls')}
       WHERE turn_id = $1 AND tool IN ('browser.act', 'browser.handoff', 'secrets.request')
       LIMIT 1`,
      [input.turnId],
    );
    if ((prior.rowCount ?? 0) > 0) return { ok: true };
    const requiresNew = parsed.data.fields.some(field => secretFieldRequiresNewValue(parsed.data.purpose, field));
    if (!requiresNew && (await deps.hasMatchingSaved(tx, input.membershipId, input.conversationId, parsed.data))) {
      return { ok: true };
    }
    try {
      const state = await createClient(browserHost).state(
        browserSessionId(input.workspaceId, { conversationId: input.conversationId }),
      );
      if (state) return { ok: true };
    } catch {
      return { ok: true };
    }
    return {
      ok: false,
      result: {
        error: 'open-browser-first',
        instruction: browserSetupInstruction,
      },
    };
  };
}
