import { ChatIcon } from '@tulipfarm/icons';
import { Link, Navigate } from '@tanstack/react-router';
import { tableDetailRoute, tableEditRoute, taskRoute, tasksRoute, workspaceRoute } from '@/router';
import { Button } from '@tulipfarm/sprout/button';
import { PageContent } from '@tulipfarm/sprout/page-content';
import { PageHeader } from '@tulipfarm/sprout/page-header';
import { StatePanel } from '@tulipfarm/sprout/state-panel';
import { SampleTable, SampleText, SampleWindow } from '@tulipfarm/sprout/state-sample';
import { useAutoReview } from '@/features/settings/use-auto-review';
import { TableDetail } from '@/features/tables/tables';
import { TaskBoard, TaskBoardSkeleton } from '@/features/task-board/task-board';
import { canonicalTaskKey } from '@/features/task-board/task-api';
import { TaskView } from '@/features/task-board/task-page';
import { useTasksTableRead as useTasksRead } from '@/features/task-board/task-data';
import { useMemberDirectory } from '@/features/tables/hooks';

export function TableDetailPage() {
  const { tableId } = tableDetailRoute.useParams();
  const { workspace, sessionId } = workspaceRoute.useRouteContext();
  const search = tableDetailRoute.useSearch();
  const navigate = tableDetailRoute.useNavigate();
  const tasks = useTasksTableId(workspace.id);
  if (tasks.kind === 'loading') return null;
  if (tasks.kind === 'ready' && tasks.data === tableId)
    return (
      <Navigate
        to="/$workspaceSlug/tasks"
        params={{ workspaceSlug: workspace.slug }}
        search={search.row ? { task: search.row } : {}}
        replace
      />
    );
  return (
    <PageContent>
      <TableDetail
        key={`${workspace.id}/${tableId}`}
        workspace={{ id: workspace.id, slug: workspace.slug, sessionId }}
        tableId={tableId}
        search={search}
        changeSearch={next => void navigate({ search: current => ({ ...current, ...next }), replace: true })}
      />
    </PageContent>
  );
}

function useTasksTableId(workspaceId: string) {
  const state = useTasksRead(workspaceId).state;
  return state.kind === 'error' ? ({ kind: 'missing' } as const) : state;
}

export function TasksPage() {
  const { workspace, sessionId } = workspaceRoute.useRouteContext();
  const search = tasksRoute.useSearch();
  const navigate = tasksRoute.useNavigate();
  const read = useTasksRead(workspace.id);
  const state = read.state;
  return (
    <PageContent data-task-page="">
      {state.kind === 'ready' && state.data ? (
        <TaskBoard
          key={`${workspace.id}/${state.data}`}
          workspace={{ id: workspace.id, slug: workspace.slug, sessionId }}
          tableId={state.data}
          search={search}
          changeSearch={next => void navigate({ search: current => ({ ...current, ...next }), replace: true })}
        />
      ) : state.kind === 'loading' ? (
        <TaskBoardSkeleton />
      ) : state.kind === 'error' ? (
        <StatePanel
          heading="h1"
          kind="error"
          title="Tasks could not be loaded"
          description="Check your connection and try again."
        >
          <Button onClick={() => void read.refresh()}>Try again</Button>
        </StatePanel>
      ) : (
        <StatePanel
          heading="h1"
          kind="unavailable"
          title="Tasks isn’t available in this workspace"
          description="Your tables are still in Tables."
        >
          <Button
            nativeButton={false}
            render={<Link to="/$workspaceSlug/tables" params={{ workspaceSlug: workspace.slug }} />}
          >
            Open tables
          </Button>
        </StatePanel>
      )}
    </PageContent>
  );
}

export function TaskPage() {
  const { key } = taskRoute.useParams();
  const { workspace, sessionId } = workspaceRoute.useRouteContext();
  const search = taskRoute.useSearch();
  const canonical = canonicalTaskKey(key);
  if (canonical && canonical !== key)
    return (
      <Navigate
        to="/$workspaceSlug/tasks/$key"
        params={{ workspaceSlug: workspace.slug, key: canonical }}
        search={search}
        replace
      />
    );
  return (
    <PageContent data-task-page="">
      <TaskView
        key={`${workspace.id}/${key}`}
        workspace={{ id: workspace.id, slug: workspace.slug, sessionId }}
        taskKey={key}
        back={search}
      />
    </PageContent>
  );
}

export function NewTablePage() {
  return <SchemaInChat />;
}
export function EditTablePage() {
  const { tableId } = tableEditRoute.useParams();
  const { workspace } = workspaceRoute.useRouteContext();
  const tasks = useTasksTableId(workspace.id);
  const members = useMemberDirectory(workspace.id).state;
  if (tasks.kind === 'loading' || members.kind === 'loading') return null;
  if (tasks.kind === 'ready' && tasks.data === tableId)
    return <Navigate to="/$workspaceSlug/tasks" params={{ workspaceSlug: workspace.slug }} replace />;
  if (members.kind === 'ready' && members.data.tableId === tableId)
    return <Navigate to="/$workspaceSlug/members" params={{ workspaceSlug: workspace.slug }} replace />;
  return <SchemaInChat tableId={tableId} />;
}

function SchemaInChat({ tableId }: { tableId?: string }) {
  const { workspace } = workspaceRoute.useRouteContext();
  const review = useAutoReview(workspace.id);
  const auto = review.loading || review.auto;
  return (
    <PageContent>
      <PageHeader
        title={tableId ? 'Change table fields' : 'Create a table'}
        back={{
          label: 'Back to tables',
          link: <Link to="/$workspaceSlug/tables" params={{ workspaceSlug: workspace.slug }} />,
        }}
      />
      <StatePanel
        kind="empty"
        icon={ChatIcon}
        title={tableId ? 'Change fields in chat' : 'Build tables in chat'}
        description={
          tableId
            ? `Tell the built-in assistant which fields to add, rename, or remove.${auto ? '' : ' Review the exact changes and their effect on existing rows in your chat before approving.'}`
            : `Describe the fields and changes you need to the built-in assistant.${auto ? '' : ' Review the exact schema and row effects in your chat before approving execution.'}`
        }
        sample={<FieldsSample edit={!!tableId} auto={auto} />}
      >
        <Button
          nativeButton={false}
          render={
            <Link
              to="/$workspaceSlug"
              params={{ workspaceSlug: workspace.slug }}
              search={tableId ? { intent: 'edit-table', tableId } : { intent: 'create-table' }}
            />
          }
        >
          <ChatIcon size="md" aria-hidden="true" />
          {tableId ? 'Change fields in chat' : 'Create table in chat'}
        </Button>
      </StatePanel>
    </PageContent>
  );
}

function FieldsSample({ edit, auto }: { edit: boolean; auto: boolean }) {
  const fields = edit
    ? [
        ['Renewal date', 'Add date'],
        ['Region', 'Make required'],
      ]
    : [
        ['Name', 'Text'],
        ['Contact email', 'Email'],
        ['Payment terms', 'Choice'],
        ['Region', 'Choice'],
      ];
  return (
    <SampleWindow icon={ChatIcon} trail={['New chat']}>
      <div className="sprout-state-panel-samples-chat">
        <p className="sprout-state-panel-samples-bubble">
          {edit
            ? 'Add a renewal date to this table and make region required.'
            : 'Track our suppliers with a name, contact email, payment terms, and region.'}
        </p>
        <p className="sprout-state-panel-samples-reply">
          {edit ? (
            'I’ll change these fields. Existing rows keep their values.'
          ) : (
            <>
              I’ll create a <strong>Suppliers</strong> table with these fields.
            </>
          )}
          {!auto && ` Review the ${edit ? 'changes' : 'schema'} before approving.`}
        </p>
        <div className="sprout-state-panel-samples-schema">
          <SampleTable
            columns={[{ label: 'Field', size: 'lg' }, { label: edit ? 'Change' : 'Type' }]}
            rows={fields.map(([field, detail]) => [
              <SampleText tone="strong">{field}</SampleText>,
              <SampleText tone="muted">{detail}</SampleText>,
            ])}
          />
        </div>
      </div>
    </SampleWindow>
  );
}
