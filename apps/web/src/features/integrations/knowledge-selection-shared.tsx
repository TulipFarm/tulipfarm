import { useState, type ComponentProps } from 'react';
import { Alert, AlertDescription } from '@tulipfarm/sprout/alert';
import { Button } from '@tulipfarm/sprout/button';
import { Checkbox } from '@tulipfarm/sprout/checkbox';
import { Label } from '@tulipfarm/sprout/label';
import { ReadersPicker } from '@/components/sharing';
import { useFeatureRead, useFeatureScope } from '@/lib/query';
import { CommandFeedback, ReadResult } from './slack-knowledge-shared';

export const KNOWLEDGE_DAY_MS = 86_400_000;
export const isoDate = (time: number) => new Date(time).toISOString().slice(0, 10);

export interface KnowledgeMember {
  id: string;
  name: string;
  email: string;
}

export function useKnowledgeAudience({
  sourceKeys,
  loadMembers,
  allowSharing = true,
}: {
  sourceKeys: readonly unknown[];
  loadMembers: (signal: AbortSignal) => Promise<{ members: KnowledgeMember[] }>;
  allowSharing?: boolean;
}) {
  const [shared, setShared] = useState(false);
  const [memberIds, setMemberIds] = useState<string[]>([]);
  const scope = useFeatureScope();
  const members = useFeatureRead({
    key: [...sourceKeys, 'members'],
    load: loadMembers,
    enabled: shared && allowSharing,
  });
  const candidates =
    members.state.kind === 'ready'
      ? members.state.data.members.filter(member => scope.kind !== 'workspace' || member.id !== scope.membershipId)
      : [];
  const ready =
    !shared ||
    (members.state.kind === 'ready' &&
      !members.state.error &&
      memberIds.length > 0 &&
      memberIds.every(id => candidates.some(member => member.id === id)));
  const reset = () => {
    setShared(false);
    setMemberIds([]);
  };
  return {
    shared,
    setShared,
    memberIds,
    setMemberIds,
    members,
    candidates,
    ready,
    workspaceId: scope.kind === 'workspace' ? scope.workspaceId : 'default',
    reset,
  };
}

export type KnowledgeAudience = ReturnType<typeof useKnowledgeAudience>;

export function KnowledgeShareSection({
  checkboxId,
  description,
  audience,
  attempted,
}: {
  checkboxId: string;
  description: string;
  audience: KnowledgeAudience;
  attempted: boolean;
}) {
  return (
    <div className="space-y-3">
      <div className="flex items-center gap-3">
        <Checkbox id={checkboxId} checked={audience.shared} onCheckedChange={audience.setShared} />
        <Label htmlFor={checkboxId}>Share with selected workspace members</Label>
      </div>
      <p className="text-sm text-muted-foreground">{description}</p>
      {audience.shared && (
        <ReadResult state={audience.members.state} retry={audience.members.refresh} label="workspace members">
          {() => (
            <ReadersPicker
              workspaceId={audience.workspaceId}
              candidates={audience.candidates}
              selectedIds={audience.memberIds}
              onChange={audience.setMemberIds}
            />
          )}
        </ReadResult>
      )}
      {attempted && !audience.ready && (
        <Alert variant="destructive">
          <AlertDescription>
            Load the current workspace members and select at least one reader, or turn off sharing to keep this source
            private.
          </AlertDescription>
        </Alert>
      )}
    </div>
  );
}

export function KnowledgeChoicePagination({
  cursors,
  nextCursor,
  ariaLabel,
  previousLabel,
  nextLabel,
  onPrevious,
  onNext,
}: {
  cursors: readonly (string | null)[];
  nextCursor: string | null;
  ariaLabel: string;
  previousLabel: string;
  nextLabel: string;
  onPrevious: () => void;
  onNext: (cursor: string) => void;
}) {
  if (cursors.length <= 1 && !nextCursor) return null;
  return (
    <nav aria-label={ariaLabel} className="flex flex-wrap gap-2">
      <Button variant="outline" disabled={cursors.length === 1} onClick={onPrevious}>
        {previousLabel}
      </Button>
      <Button
        variant="outline"
        disabled={!nextCursor}
        onClick={() => {
          if (nextCursor) onNext(nextCursor);
        }}
      >
        {nextLabel}
      </Button>
    </nav>
  );
}

export function KnowledgeSelectionFooter({
  commandState,
  retry,
  locked,
  submitDisabled,
  saveLabel,
  savingLabel,
  onClose,
}: {
  commandState: ComponentProps<typeof CommandFeedback>['state'];
  retry: () => Promise<void>;
  locked: boolean;
  submitDisabled: boolean;
  saveLabel: string;
  savingLabel: string;
  onClose: () => void;
}) {
  const busy = commandState.kind === 'sending';
  return (
    <>
      <CommandFeedback state={commandState} retry={retry} />
      <div className="flex flex-wrap gap-2">
        <Button type="submit" disabled={locked || submitDisabled} aria-busy={busy}>
          {busy ? savingLabel : saveLabel}
        </Button>
        <Button variant="ghost" disabled={locked} onClick={onClose}>
          Cancel selection
        </Button>
      </div>
      {locked && (
        <p role="status" className="text-sm text-muted-foreground">
          Keep this selection open until the save is confirmed. A timed-out request may still complete.
        </p>
      )}
    </>
  );
}
