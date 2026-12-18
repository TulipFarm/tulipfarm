import { ArchiveIcon, ArchiveUpIcon } from '@tulipfarm/icons';
import { ReviewRow, ReviewRows } from '@tulipfarm/sprout/review-card';
import type { DefinitionLifecycleProposal, WorkflowLifecycleProposal } from '@tulipfarm/agents/draft-contracts';
import {
  DraftCardShell,
  DraftTechnicalDetails,
  draftStatusBadges,
  TechnicalDetail,
  type DraftCardSharedProps,
} from './draft-card-shell';

const copy = {
  'workflow-archive': {
    noun: 'workflow',
    label: 'Review workflow archive',
    verb: 'Archive',
    done: 'archived',
    doing: 'Archiving…',
    explanation:
      "Archiving stops each workflow's triggers and blocks its unfinished runs. Run history stays readable, and you can restore it later from Archived.",
    saved: 'Their run history stays on the Workflows page under Archived.',
  },
  'workflow-restore': {
    noun: 'workflow',
    label: 'Review workflow restore',
    verb: 'Restore',
    done: 'restored',
    doing: 'Restoring…',
    explanation:
      'Restored workflows come back disabled, with their definition and run history. Activate one when it should run again; webhooks need a new key.',
    saved: 'They are disabled until you activate them.',
  },
  'agent-archive': {
    noun: 'agent',
    label: 'Review agent archive',
    verb: 'Archive',
    done: 'archived',
    doing: 'Archiving…',
    explanation:
      'Archiving hides each agent, turns it off, ends its activations and archives its trigger workflows. Its team, sharing and history stay, and you can restore it later from Archived.',
    saved: 'Find them on the Agents page under Archived.',
  },
  'agent-restore': {
    noun: 'agent',
    label: 'Review agent restore',
    verb: 'Restore',
    done: 'restored',
    doing: 'Restoring…',
    explanation:
      'Restored agents come back turned off, with their team, sharing and history. A manager turns one on and activates it when it should run again.',
    saved: 'They stay off until a manager turns them on and activates them.',
  },
  'skill-archive': {
    noun: 'skill',
    label: 'Review skill archive',
    verb: 'Archive',
    done: 'archived',
    doing: 'Archiving…',
    explanation:
      'Archived skills leave the skill list and cannot be added to more agents. Agents already using them keep working, and you can restore them later.',
    saved: 'Find them on the Skills page under Archived.',
  },
  'skill-restore': {
    noun: 'skill',
    label: 'Review skill restore',
    verb: 'Restore',
    done: 'restored',
    doing: 'Restoring…',
    explanation: 'Restored skills return to the skill list as they were when archived.',
    saved: 'They are back in the skill list.',
  },
} as const;

type LifecycleProposal = WorkflowLifecycleProposal | DefinitionLifecycleProposal;
function itemsOf(proposal: LifecycleProposal) {
  switch (proposal.kind) {
    case 'workflow-archive':
    case 'workflow-restore':
      return proposal.input.workflows.map(item => ({ ...item, detail: `Revision ${item.revision}` }));
    case 'agent-archive':
    case 'agent-restore':
      return proposal.input.agents.map(item => ({ ...item, detail: null }));
    case 'skill-archive':
    case 'skill-restore':
      return proposal.input.skills.map(item => ({ ...item, detail: `Version ${item.version}` }));
  }
}

export function LifecycleDraftCard({
  shared,
  proposal,
}: {
  shared: DraftCardSharedProps;
  proposal: LifecycleProposal;
}) {
  const { id, draft } = shared;
  const items = itemsOf(proposal);
  const text = copy[proposal.kind];
  const archiving = text.verb === 'Archive';
  const noun = text.noun;
  const Noun = noun[0]!.toUpperCase() + noun.slice(1);
  const count = items.length === 1 ? `1 ${noun}` : `${items.length} ${noun}s`;
  const badge = draftStatusBadges({ doing: text.doing, done: text.done });
  return (
    <DraftCardShell
      shared={shared}
      label={text.label}
      icon={archiving ? <ArchiveIcon size="md" /> : <ArchiveUpIcon size="md" />}
      title={items.length === 1 ? `${text.verb} “${items[0]!.name}”` : `${text.verb} ${count}`}
      badge={badge[draft.status]}
      saveLabel={items.length === 1 ? `${text.verb} ${noun}` : `${text.verb} ${count}`}
      saveVariant={archiving ? 'destructive' : 'default'}
      statusMessages={{
        stale: `A ${noun} changed after this draft. Nothing was ${text.done}. Ask chat for a fresh draft.`,
        failed: `The ${noun}s could not be ${text.done}. Ask chat to retry.`,
        preparing: `Your approval is recorded. ${text.doing}`,
        saved: `${items.length === 1 ? `${Noun} ${text.done}.` : `${count} ${text.done}.`} ${text.saved}`,
        dismissed: `Draft dismissed. Nothing was ${text.done}.`,
      }}
    >
      <ReviewRows>
        {items.map(item => (
          <ReviewRow key={item.id} label={Noun}>
            <span className="break-words">{item.name}</span>
          </ReviewRow>
        ))}
      </ReviewRows>
      <p className="text-xs text-muted-foreground">{text.explanation}</p>
      <DraftTechnicalDetails id={id} digest={draft.digest}>
        {items.map(item => (
          <TechnicalDetail key={item.id} term={item.name}>
            {item.detail ? `${item.id} · ${item.detail}` : item.id}
          </TechnicalDetail>
        ))}
      </DraftTechnicalDetails>
    </DraftCardShell>
  );
}
