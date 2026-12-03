import { useRef } from 'react';
import { Link, useParams } from '@tanstack/react-router';
import { Button } from '@tulipfarm/sprout/button';
import { MessageResponse } from '@tulipfarm/sprout/message-response';
import { workflowPath } from './github-download';

export function StepNarration({ text }: { text: string }) {
  const workspaceSlug = useParams({ strict: false }).workspaceSlug;
  return (
    <div data-step-narration className="text-sm text-muted-foreground">
      <MessageResponse
        renderLink={(href, label) => {
          const workflowId = workspaceSlug && workflowPath(href, workspaceSlug);
          return workflowId ? (
            <Link to="/$workspaceSlug/workflows/$workflowId" params={{ workspaceSlug, workflowId }}>
              {label}
            </Link>
          ) : (
            <a href={href} target="_blank" rel="noopener noreferrer">
              {label}
            </a>
          );
        }}
      >
        {text}
      </MessageResponse>
    </div>
  );
}

export function LiveNarration({ text, saved }: { text: string; saved: string }) {
  const seen = useRef({ text: '', id: 0 });
  const thought = text || (saved && seen.current.text.startsWith(saved.trim()) ? saved : '');
  if (thought && !thought.startsWith(seen.current.text) && !seen.current.text.startsWith(thought)) seen.current.id++;
  if (thought) seen.current.text = thought;
  if (!thought) return null;
  return (
    <div data-live-narration className="ml-7">
      <div key={seen.current.id} className="animate-in fade-in duration-500">
        <StepNarration text={thought} />
      </div>
    </div>
  );
}

export function BlockingWorkflows({ workflows }: { workflows: readonly { id: string; name: string }[] }) {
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
