import { useState } from 'react';
import { ArrowRightIcon, ChevronDownIcon, ExternalLinkIcon } from '@tulipfarm/icons';
import { EntityAvatar } from '@tulipfarm/sprout/avatar';
import { Button } from '@tulipfarm/sprout/button';
import { MessageResponse } from '@tulipfarm/sprout/message-response';
import type { HelloKnowledgePreview } from '@/features/hello/hello-storage';

export function HelloKnowledgeCard({
  knowledge,
  primaryTool,
  accountOpen,
  onConnect,
}: {
  knowledge: HelloKnowledgePreview;
  primaryTool?: string | null;
  accountOpen: boolean;
  onConnect: () => void;
}) {
  const [detailsOpen, setDetailsOpen] = useState(false);
  const pageCountLabel = `${knowledge.pages.length} ${knowledge.pages.length === 1 ? 'page' : 'pages'}`;
  const ctaLabel = primaryTool ? `Connect ${primaryTool}` : 'Connect tools';

  return (
    <div className="space-y-4">
      <div className="rounded-xl border bg-card">
        <div className="flex items-center gap-2.5 px-3.5 py-2">
          <EntityAvatar
            seed={knowledge.domain}
            name={knowledge.companyName}
            image={knowledge.favicon ?? null}
            size="sm"
            shape="square"
          />
          <p className="min-w-0 flex-1 truncate text-sm text-foreground">
            <span className="font-medium">{knowledge.companyName}</span>
            <span className="text-muted-foreground">
              {' '}
              · {knowledge.domain} · {pageCountLabel} read
            </span>
          </p>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            aria-expanded={detailsOpen}
            onClick={() => setDetailsOpen(open => !open)}
          >
            {detailsOpen ? 'Hide' : 'Details'}
            <span
              className={
                detailsOpen ? 'inline-flex rotate-180 transition-transform' : 'inline-flex transition-transform'
              }
            >
              <ChevronDownIcon size="xs" aria-hidden="true" />
            </span>
          </Button>
        </div>

        {detailsOpen && (
          <div className="space-y-3 border-t px-3.5 py-3">
            <p className="text-sm text-muted-foreground">{knowledge.summary}</p>
            <div className="flex flex-wrap gap-1.5" aria-label="Pages read">
              {knowledge.pages.map(page => (
                <a
                  key={page.url}
                  href={page.url}
                  target="_blank"
                  rel="noreferrer"
                  className="inline-flex max-w-full items-center gap-1 rounded-full border bg-muted/40 px-2.5 py-0.5 text-xs text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
                >
                  <span className="truncate">{page.path === '/' ? 'Homepage' : page.path}</span>
                  <ExternalLinkIcon size="xs" aria-hidden="true" />
                </a>
              ))}
            </div>
            <dl className="space-y-1.5 text-sm">
              {knowledge.facts.map(fact => (
                <div key={`${fact.label}:${fact.detail}`} className="flex flex-col gap-0.5 sm:flex-row sm:gap-2">
                  <dt className="shrink-0 font-medium text-foreground sm:w-32">{fact.label}</dt>
                  <dd className="text-muted-foreground">{fact.detail}</dd>
                </div>
              ))}
            </dl>
          </div>
        )}
      </div>

      <div className="space-y-2 text-sm text-foreground">
        <p className="font-medium text-foreground">{knowledge.deliverableTitle}</p>
        <MessageResponse>{knowledge.deliverableBody}</MessageResponse>
      </div>

      {!accountOpen && (
        <div className="flex flex-wrap items-center gap-3 pt-1">
          <Button type="button" size="sm" onClick={onConnect}>
            {ctaLabel}
            <ArrowRightIcon size="sm" aria-hidden="true" />
          </Button>
          <span className="text-xs text-muted-foreground">or ask a follow-up below</span>
        </div>
      )}
    </div>
  );
}
