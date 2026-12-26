import { Link, useParams } from '@tanstack/react-router';
import { Button } from '@tulipfarm/sprout/button';
import { Message, MessageBubble, MessageContent } from '@tulipfarm/sprout/message';
import type { ProblemMessage } from './progress-messages';

export function ReplyProblems({ problems }: { problems: readonly ProblemMessage[] }) {
  if (!problems.length) return null;
  return (
    <Message align="start">
      <MessageContent>
        {problems.map(({ id, label, detail, blockingWorkflows }) => (
          <div key={id} data-problem-message className="min-w-0">
            <span className="sr-only">TulipFarm said</span>
            <MessageBubble variant="muted">
              <p className="font-medium">{label}</p>
              <p>{detail}</p>
              {blockingWorkflows ? <BlockingWorkflows workflows={blockingWorkflows} /> : null}
            </MessageBubble>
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
