import { LockIcon } from '@tulipfarm/icons';
import { Badge } from '@tulipfarm/sprout/badge';
import { PageContent } from '@tulipfarm/sprout/page-content';
import { PageHeader } from '@tulipfarm/sprout/page-header';
import { SettingsGroup } from '@tulipfarm/sprout/settings-list';
import { useAssistantName } from '@/features/chat/bud-context';
import { AssistantNameSetting } from '@/features/settings/assistant-name';
import { OutputStyleSetting } from '@/features/settings/output-style';
import { PersonalMemoryEditor } from '@/features/settings/personal-memory';
import { workspaceRoute } from '@/router';

export function AssistantSettingsPage() {
  const assistantName = useAssistantName();
  const { user, workspace } = workspaceRoute.useRouteContext();
  return (
    <PageContent>
      <PageHeader titleId="assistant-heading" focusable title="Assistant & memory" />
      <div className="space-y-6 pb-20 pt-2">
        <div className="space-y-1.5">
          <div className="flex flex-wrap items-center gap-2.5">
            <p aria-hidden="true" className="text-xl font-semibold tracking-tight text-foreground">
              Assistant & memory
            </p>
            <Badge variant="secondary">
              <LockIcon size="xs" aria-hidden="true" />
              Private to you · {workspace.name}
            </Badge>
          </div>
          <p className="text-sm text-muted-foreground">
            How {assistantName} talks to you and what it remembers in {workspace.name}. Other workspace members cannot
            see these settings.
          </p>
        </div>
        <SettingsGroup title="Name" titleId="assistant-name-heading">
          <AssistantNameSetting key={`name:${workspace.id}:${user.id}`} />
        </SettingsGroup>
        <SettingsGroup title={`${assistantName} output style`} titleId="output-style-heading">
          <OutputStyleSetting key={`style:${workspace.id}:${user.id}`} workspaceId={workspace.id} />
        </SettingsGroup>
        <PersonalMemoryEditor
          key={`memory:${workspace.id}:${user.id}`}
          workspaceId={workspace.id}
          workspaceName={workspace.name}
        />
      </div>
    </PageContent>
  );
}
