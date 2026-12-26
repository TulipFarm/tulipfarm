import { MonsterAvatar } from '@tulipfarm/sprout/monster-avatar';
import { Bud } from './bud';

export function ReplyProgress({
  agentId,
  label,
}: {
  agentId?: string | null | undefined;
  label?: string | null | undefined;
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
        className="reply-progress-avatar"
        aria-hidden="true"
      >
        {agentId ? <MonsterAvatar agentId={agentId} size={24} /> : <Bud size={24} />}
      </span>
      {label || 'Thinking'}
    </div>
  );
}
