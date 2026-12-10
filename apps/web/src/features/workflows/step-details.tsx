import { useState, type ReactNode } from 'react';
import { CodeIcon } from '@tulipfarm/icons';
import { Badge } from '@tulipfarm/sprout/badge';
import { Button } from '@tulipfarm/sprout/button';
import { CodeBlock } from '@tulipfarm/sprout/code-block';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@tulipfarm/sprout/collapsible';
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@tulipfarm/sprout/dialog';
import {
  WorkflowStepIcon,
  workflowKindLabels,
  workflowStepLabels,
  type WorkflowDiagramNode,
} from '@/components/workflow-diagram';
import type { WorkflowStepDetails } from './diagram-model';
import { codeLanguages } from './code-languages';

function codePreviewLines(source: string) {
  const lines = source.split('\n');
  return {
    lineCount: lines.length,
    excerpt: lines.slice(0, 4).join('\n'),
  };
}

export function StepDetails({
  node,
  details,
  onInspect,
  task,
  content,
}: {
  node: WorkflowDiagramNode;
  details: WorkflowStepDetails;
  onInspect: (id: string) => void;
  task?: { title: string; status: string; onOpen: () => void } | undefined;
  content?: ReactNode;
}) {
  const [codeOpen, setCodeOpen] = useState(false);
  const step = 'kind' in details.configuration ? details.configuration : undefined;
  const codeInfo = step?.kind === 'code' ? codePreviewLines(step.source) : null;
  const codeFilename = step?.kind === 'code' ? `${step.id}.${codeLanguages[step.language].extension}` : '';
  const visibleFacts = details.facts.filter(fact => fact.value !== node.summary);
  return (
    <section aria-label="Step details" className="workflow-inspector">
      <header className="flex items-start gap-3">
        <WorkflowStepIcon kind={node.kind} identity={node.identity} />
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <p className="text-xs text-muted-foreground">{workflowKindLabels[node.kind]}</p>
            {node.state !== 'definition' && <Badge variant="secondary">{workflowStepLabels[node.state]}</Badge>}
          </div>
          <h3 className="wrap-anywhere text-base font-medium text-foreground">{node.title}</h3>
        </div>
      </header>
      {node.summary && <p className="wrap-anywhere text-sm text-muted-foreground">{node.summary}</p>}
      {(node.state !== 'definition' || visibleFacts.length > 0) && (
        <dl className="space-y-3 text-sm">
          {node.state !== 'definition' && (
            <div>
              <dt className="mb-0.5 text-xs text-muted-foreground">Progress</dt>
              <dd className="text-foreground">{workflowStepLabels[node.state]}</dd>
            </div>
          )}
          {visibleFacts.map((fact, index) => (
            <div key={`${index}:${fact.label}`}>
              <dt className="mb-0.5 text-xs text-muted-foreground">{fact.label}</dt>
              <dd className="wrap-anywhere text-foreground">{fact.value}</dd>
            </div>
          ))}
        </dl>
      )}
      {step?.kind === 'code' && codeInfo && (
        <div className="min-w-0 space-y-2 rounded-lg border border-border bg-muted/40 p-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex min-w-0 items-center gap-2">
              <CodeIcon size="sm" aria-hidden="true" />
              <span className="truncate font-mono text-xs font-medium text-foreground">{codeFilename}</span>
            </div>
            <div className="flex shrink-0 items-center gap-2">
              <span className="text-xs text-muted-foreground">
                {codeInfo.lineCount} {codeInfo.lineCount === 1 ? 'line' : 'lines'}
              </span>
              <Button variant="outline" size="sm" onClick={() => setCodeOpen(true)}>
                View code
              </Button>
            </div>
          </div>
          <div className="line-clamp-4 overflow-hidden rounded-md bg-background/80 px-2.5 py-2 font-mono text-xs text-muted-foreground whitespace-pre">
            {codeInfo.excerpt}
          </div>
          <Dialog open={codeOpen} onOpenChange={setCodeOpen}>
            <DialogContent size="form">
              <DialogHeader>
                <DialogTitle>{codeFilename}</DialogTitle>
                <DialogDescription>
                  {codeLanguages[step.language].name} · {codeInfo.lineCount}{' '}
                  {codeInfo.lineCount === 1 ? 'line' : 'lines'}
                </DialogDescription>
              </DialogHeader>
              <DialogBody>
                <div className="min-w-0 max-w-full">
                  <CodeBlock code={step.source} language={step.language} filename={codeFilename} variant="inline" />
                </div>
              </DialogBody>
            </DialogContent>
          </Dialog>
        </div>
      )}
      {details.gates.length > 0 && (
        <div className="space-y-1.5 border-t border-border pt-3">
          <h4 className="text-xs font-medium text-muted-foreground">Runs only when</h4>
          <ul className="space-y-1 text-sm">
            {details.gates.map(gate => (
              <li key={`${gate.stepId}:${gate.choice}`} className="wrap-anywhere">
                {gate.label}: <strong className="font-medium text-foreground">{gate.choice}</strong>
              </li>
            ))}
          </ul>
          {details.gates.length > 1 && (
            <p className="text-xs text-muted-foreground">Every condition above must match.</p>
          )}
        </div>
      )}
      {details.references.length > 0 && (
        <div className="space-y-2 border-t border-border pt-3">
          <h4 className="text-xs font-medium text-muted-foreground">Uses output from</h4>
          <div className="flex flex-wrap gap-1.5">
            {details.references.map(source => (
              <Button key={source.stepId} variant="secondary" size="sm" onClick={() => onInspect(source.stepId)}>
                {source.label}
              </Button>
            ))}
          </div>
        </div>
      )}
      {task && (
        <div className="space-y-1 border-t border-border pt-3">
          <p className="text-xs text-muted-foreground">Linked agent task · {task.status}</p>
          <Button variant="link" size="sm" onClick={task.onOpen}>
            {task.title}
          </Button>
        </div>
      )}
      {content}
      <div className="min-w-0 border-t border-border pt-3 text-xs">
        <Collapsible>
          <CollapsibleTrigger render={<Button variant="ghost" size="sm" />}>Details</CollapsibleTrigger>
          <CollapsibleContent>
            <div className="min-w-0 max-w-full space-y-2 pt-2">
              <p className="text-muted-foreground">Read-only configuration. Make changes in chat.</p>
              <CodeBlock
                code={JSON.stringify(details.configuration, null, 2)}
                language="json"
                filename="configuration.json"
                variant="inline"
                lineNumbers={false}
              />
            </div>
          </CollapsibleContent>
        </Collapsible>
      </div>
    </section>
  );
}
