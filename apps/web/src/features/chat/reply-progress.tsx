import { useState } from 'react';
import { MonsterAvatar } from '@tulipfarm/sprout/monster-avatar';
import { duration, useNow } from '@/lib/elapsed';
import { Bud } from './bud';

export function ReplyProgress({
  agentId,
  label,
  stepKey,
}: {
  agentId?: string | null | undefined;
  label?: string | null | undefined;
  stepKey?: string | null | undefined;
}) {
  return (
    <div
      data-slot="reply-progress"
      role="status"
      className="flex min-w-0 items-center gap-2 text-sm text-muted-foreground"
    >
      <span
        data-slot="reply-progress-avatar"
        data-agent-id={agentId ?? undefined}
        className="reply-progress-avatar agent-working-ring"
        aria-hidden="true"
      >
        {agentId ? <MonsterAvatar agentId={agentId} size={24} /> : <Bud size={24} />}
      </span>
      {label || 'Thinking'}
      {stepKey && <StepTime key={stepKey} />}
    </div>
  );
}

function StepTime() {
  const [start] = useState(() => Date.now());
  const elapsed = useNow(true) - start;
  if (elapsed < 10_000) return null;
  return (
    <span data-slot="reply-progress-time" className="tabular-nums" aria-hidden="true">
      {duration(elapsed)}
    </span>
  );
}
