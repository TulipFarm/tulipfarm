import { RefreshIcon } from '@tulipfarm/icons';
import { Button } from '@tulipfarm/sprout/button';
import { Field } from '@tulipfarm/sprout/field';
import { Input } from '@tulipfarm/sprout/input';
import { MonsterAvatar } from '@tulipfarm/sprout/monster-avatar';

export function AgentAvatarNameRow({
  agentId,
  avatarSeed,
  name,
  error,
  disabled,
  placeholder = 'People Ops helper',
  onNameChange,
  onShuffleAvatar,
}: {
  agentId: string;
  avatarSeed?: string | undefined;
  name: string;
  error?: string | undefined;
  disabled?: boolean | undefined;
  placeholder?: string | undefined;
  onNameChange: (name: string) => void;
  onShuffleAvatar: (seed: string) => void;
}) {
  return (
    <div className="flex flex-col gap-3 sm:flex-row sm:items-end sm:gap-4">
      <div className="flex shrink-0 items-center gap-2.5">
        <MonsterAvatar agentId={avatarSeed ?? agentId} size={56} />
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={disabled}
          aria-label="Shuffle avatar"
          onClick={() => onShuffleAvatar(crypto.randomUUID())}
        >
          <RefreshIcon data-icon="inline-start" aria-hidden="true" />
          Shuffle
        </Button>
      </div>
      <div className="min-w-0 flex-1">
        <Field id="agent-name" label="Agent name" required error={error}>
          <Input
            value={name}
            maxLength={120}
            placeholder={placeholder}
            disabled={disabled}
            onChange={event => onNameChange(event.target.value)}
          />
        </Field>
      </div>
    </div>
  );
}
