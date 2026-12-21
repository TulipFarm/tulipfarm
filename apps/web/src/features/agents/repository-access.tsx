import { useState } from 'react';
import { Button } from '@tulipfarm/sprout/button';
import {
  Combobox,
  ComboboxContent,
  ComboboxEmpty,
  ComboboxInput,
  ComboboxItem,
  ComboboxList,
} from '@tulipfarm/sprout/combobox';
import { CheckboxField } from '@tulipfarm/sprout/field';
import { useFeatureRead } from '@/lib/query';
import { useGitHubAccounts } from '@/features/integrations/queries';
import { githubKnowledgeApi, githubSourceKeys } from '@/features/integrations/github-knowledge-api';
import { discoverGitHubRepositories } from '@/features/integrations/github-repositories';
import { useTableWrite } from '@/features/tables/use-table-write';
import { WriteFeedback } from '@/features/tables/feedback';
import type { agentApi } from './api';
import { AgentRead } from './feedback';
import { agentKeys } from './queries';
import { repositoryActions, type RepositoryAction, type RepositoryScope } from './repository-grants';

type Client = ReturnType<typeof agentApi>['repositoryGrants'];
type Target = Pick<RepositoryScope, 'agentId' | 'revision'> & { workspaceId: string; client: Client };

const labels: Record<RepositoryAction, string> = {
  repair: 'Push fixes',
  review: 'Review pull requests',
  resolve: 'Resolve review threads',
  approve: 'Approve pull requests',
  merge: 'Merge pull requests',
};

function Picker({
  label,
  options,
  value,
  select,
}: {
  label: string;
  options: Map<string, string>;
  value: string | null;
  select: (id: string | null) => void;
}) {
  return (
    <Combobox<string>
      items={[...options.keys()]}
      value={value}
      onValueChange={select}
      itemToStringLabel={id => options.get(id) ?? ''}
    >
      <ComboboxInput aria-label={label} placeholder={`Search ${label}`} />
      <ComboboxContent>
        <ComboboxEmpty>No matches.</ComboboxEmpty>
        <ComboboxList>
          {(id: string) => (
            <ComboboxItem key={id} value={id}>
              {options.get(id)}
            </ComboboxItem>
          )}
        </ComboboxList>
      </ComboboxContent>
    </Combobox>
  );
}

export function RepositoryAccess({ target }: { target: Target }) {
  const accounts = useGitHubAccounts(target.workspaceId);
  const [accountId, select] = useState<string | null>(null);
  return (
    <section aria-label="Repository grants" className="grid gap-3 text-sm">
      <h3 className="font-medium">Repository grants</h3>
      <p>
        No actions are granted by default. Grants apply only to your tasks with this agent revision, GitHub account and
        repository. GitHub permissions still apply.
      </p>
      <AgentRead state={accounts.state} refresh={accounts.refresh}>
        {data => {
          const choices = data.accounts.filter(a => a.state === 'active' && a.useForCoding && a.identity);
          if (!choices.length) return <p>Connect a GitHub account and enable coding in Integrations.</p>;
          const account = choices.find(a => a.id === accountId);
          return (
            <>
              <Picker
                label="GitHub accounts"
                options={new Map(choices.map(a => [a.id, `@${a.identity?.login}`]))}
                value={account?.id ?? null}
                select={select}
              />
              {account?.identity && (
                <Repositories
                  key={`${account.id}:${account.generation}:${account.identity.id}`}
                  target={target}
                  accountId={account.id}
                  generation={account.generation}
                  identityId={account.identity.id}
                />
              )}
            </>
          );
        }}
      </AgentRead>
    </section>
  );
}

function Repositories({
  target,
  accountId,
  generation,
  identityId,
}: {
  target: Target;
  accountId: string;
  generation: number;
  identityId: string;
}) {
  const [repositoryId, select] = useState<string | null>(null);
  const repositories = useFeatureRead({
    key: [...githubSourceKeys, 'grant-repositories', accountId, generation, identityId],
    load: signal => {
      const api = githubKnowledgeApi(target.workspaceId);
      return discoverGitHubRepositories(
        {
          async discover(id, cursor, abort) {
            const page = await api.discover(id, cursor, abort);
            if (page.binding.githubUserId !== identityId || page.binding.accountGeneration !== generation)
              throw new Error('GitHub account changed.');
            return page;
          },
        },
        accountId,
        signal,
      );
    },
  });
  return (
    <AgentRead state={repositories.state} refresh={repositories.refresh}>
      {items => {
        if (!items.length) return <p>No repositories available for this account.</p>;
        const options = new Map(items.map(item => [item.repositoryId, item.fullName]));
        return (
          <>
            <Picker label="repositories" options={options} value={repositoryId} select={select} />
            {repositoryId && options.has(repositoryId) && (
              <Grants
                key={repositoryId}
                client={target.client}
                scope={{ agentId: target.agentId, revision: target.revision, identityId, repositoryId }}
              />
            )}
          </>
        );
      }}
    </AgentRead>
  );
}

function Grants({ client, scope }: { client: Client; scope: RepositoryScope }) {
  const read = useFeatureRead({
    key: [...agentKeys.detail(scope.agentId), 'repository-grants', scope],
    load: signal => client.read(scope, signal),
  });
  const [draft, setDraft] = useState<RepositoryAction[] | null>(null);
  const write = useTableWrite(
    (actions: RepositoryAction[]) => client.replace(scope, actions),
    () => {
      setDraft(null);
      void read.refresh();
    },
  );
  const busy = write.state.kind === 'sending';
  return (
    <AgentRead state={read.state} refresh={read.refresh}>
      {saved => {
        const actions = draft ?? saved;
        const changed = repositoryActions.some(action => saved.includes(action) !== actions.includes(action));
        const locked = busy || read.state.kind !== 'ready' || read.state.refreshing || !!read.state.error;
        return (
          <>
            {repositoryActions.map(action => (
              <CheckboxField
                key={action}
                id={`repository-grant-${action}`}
                label={labels[action]}
                checked={actions.includes(action)}
                disabled={locked}
                onCheckedChange={checked => {
                  write.reset();
                  setDraft(checked ? [...actions, action] : actions.filter(item => item !== action));
                }}
              />
            ))}
            <div>
              <Button type="button" disabled={locked || !changed} onClick={() => void write.submit(actions)}>
                {actions.length || !changed ? 'Save grants' : 'Revoke all grants'}
              </Button>
            </div>
            <WriteFeedback state={write.state} checkStatus={() => void read.refresh()} />
            {write.state.kind === 'accepted' && <p role="status">Repository grants saved.</p>}
          </>
        );
      }}
    </AgentRead>
  );
}
