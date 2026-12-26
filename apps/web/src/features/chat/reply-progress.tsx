import { Link, useParams } from '@tanstack/react-router';
import { Button } from '@tulipfarm/sprout/button';
import { Message, MessageBubble, MessageContent } from '@tulipfarm/sprout/message';
import { AssistantText } from './conversation-entry';
import type { ProgressMessage } from './progress-messages';

export function ReplyProgress({
  workspaceId,
  chatId,
  messages,
}: {
  workspaceId: string;
  chatId: string;
  messages: readonly ProgressMessage[];
}) {
  if (!messages.length) return null;
  return (
    <Message align="start">
      <MessageContent>
        {messages.map(({ id, text, problem }) => (
          <div key={id} data-progress-message className="min-w-0">
            <span className="sr-only">TulipFarm said</span>
            {problem ? (
              <MessageBubble variant="muted">
                <p className="font-medium">{problem.label}</p>
                <p>{problem.detail}</p>
                {problem.blockingWorkflows ? <BlockingWorkflows workflows={problem.blockingWorkflows} /> : null}
              </MessageBubble>
            ) : (
              <AssistantText workspaceId={workspaceId} chatId={chatId} text={text} />
            )}
          </div>
        ))}
      </MessageContent>
    </Message>
  );
}

function BlockingWorkflows({ workflows }: { workflows: readonly { id: string; name: string }[] }) {
  const workspaceSlug = useParams({ strict: false }).workspaceSlug;
  if (!workspaceSlug) return null;
  return (
    <ul aria-label="Workflows that use this table" className="grid gap-1">
      {workflows.map(workflow => (
        <li key={workflow.id}>
          <Button
            variant="link"
            size="sm"
            nativeButton={false}
            render={
              <Link to="/$workspaceSlug/workflows/$workflowId" params={{ workspaceSlug, workflowId: workflow.id }} />
            }
          >
            {workflow.name}
          </Button>
        </li>
      ))}
    </ul>
  );
}
