import { useState } from 'react';
import { CheckCircleIcon, CloseIcon } from '@tulipfarm/icons';
import { Button } from '@tulipfarm/sprout/button';
import { Field } from '@tulipfarm/sprout/field';
import { Input } from '@tulipfarm/sprout/input';
import { PopoverDescription, PopoverTitle } from '@tulipfarm/sprout/popover';
import { Skeleton } from '@tulipfarm/sprout/skeleton';
import { PopoverClose } from '@/components/ui/popover-close';
import { slackChannelLabel } from '@/components/slack-channel-name';
import { SlackChannelPicker } from '@/features/agents/slack-channel-picker';
import { useAgentSlackApi, useAgentSlackChannel, useAgentSlackChoices } from '@/features/agents/slack-queries';

const channelPattern = /^[CG][A-Z0-9]+$/;

export function CoachSlackBindPopoverBody({
  workspaceId,
  agentId,
  agentName,
  onConnected,
  onOpenSettings,
}: {
  workspaceId: string;
  agentId: string;
  agentName: string;
  onConnected: () => void;
  onOpenSettings: () => void;
}) {
  const [channelId, setChannelId] = useState('');
  const [channelLabel, setChannelLabel] = useState('');
  const [manual, setManual] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [connectedChannel, setConnectedChannel] = useState<string | null>(null);

  const api = useAgentSlackApi(workspaceId);
  const choices = useAgentSlackChoices(workspaceId, null, !manual);
  const validChannel = channelPattern.test(channelId);
  const channelRead = useAgentSlackChannel(api, channelId, validChannel);

  const channelStatus = channelRead.state.kind === 'ready' ? channelRead.state.data : null;

  const alreadyAttachedHere = channelStatus !== null && channelStatus.agentId === agentId;
  const occupiedByOther = channelStatus !== null && channelStatus.occupied && channelStatus.agentId !== agentId;
  const checkingChannel =
    validChannel &&
    (channelRead.state.kind === 'loading' || (channelRead.state.kind === 'ready' && channelRead.state.refreshing));
  const channelCheckFailed =
    validChannel &&
    (channelRead.state.kind === 'unavailable' || (channelRead.state.kind === 'ready' && !!channelRead.state.error));

  async function handleConnect() {
    if (!validChannel || !channelStatus || alreadyAttachedHere || submitting) return;
    setSubmitting(true);
    setError(null);
    try {
      await api.attach(channelId, agentId, channelStatus.version);
      setConnectedChannel(channelLabel ? `#${channelLabel}` : channelId);
      onConnected();
    } catch (failure) {
      setError(
        failure instanceof Error ? failure.message : 'Could not connect this channel. Make sure TulipFarm is in it.',
      );
    } finally {
      setSubmitting(false);
    }
  }

  if (connectedChannel) {
    return (
      <div className="flex flex-col gap-3">
        <div className="flex items-start justify-between gap-2">
          <div className="flex items-center gap-2 text-success">
            <CheckCircleIcon size="md" aria-hidden="true" />
            <PopoverTitle>Connected to {connectedChannel}</PopoverTitle>
          </div>
          <PopoverClose aria-label="Close Slack setup">
            <CloseIcon size="sm" aria-hidden="true" />
          </PopoverClose>
        </div>
        <PopoverDescription>
          Teammates can now @mention {agentName} in {connectedChannel}.
        </PopoverDescription>
      </div>
    );
  }

  const availableChoices =
    choices.state.kind === 'ready' && choices.state.data.kind === 'available' ? choices.state.data.items : null;
  const choicesUnavailable =
    choices.state.kind === 'ready' && choices.state.data.kind === 'unavailable' ? choices.state.data.message : null;
  const choicesErrored = choices.state.kind === 'unavailable';

  return (
    <div className="flex flex-col gap-3">
      <div className="flex items-start justify-between gap-2">
        <div className="flex min-w-0 flex-col gap-0.5">
          <PopoverTitle>Connect {agentName} to Slack</PopoverTitle>
          <PopoverDescription>
            Choose a channel where teammates can @mention this agent. Invite the TulipFarm app to the channel first.
          </PopoverDescription>
        </div>
        <PopoverClose aria-label="Close Slack setup">
          <CloseIcon size="sm" aria-hidden="true" />
        </PopoverClose>
      </div>

      {manual || choicesUnavailable || choicesErrored ? (
        <div className="flex flex-col gap-2">
          {choicesUnavailable && <p className="text-xs text-muted-foreground">{choicesUnavailable}</p>}
          <Field
            id="coach-slack-channel-id"
            label="Slack channel ID"
            required
            helper="Starts with C or G (found at the bottom of Slack channel details)."
          >
            <Input
              value={channelId}
              placeholder="C0123456789"
              onChange={event => {
                setChannelId(event.target.value.trim());
                setChannelLabel('');
                setError(null);
              }}
            />
          </Field>
          {!choicesUnavailable && !choicesErrored && (
            <div className="flex justify-start">
              <Button variant="ghost" size="sm" onClick={() => setManual(false)}>
                Browse channels instead
              </Button>
            </div>
          )}
        </div>
      ) : choices.state.kind === 'loading' ? (
        <div role="status" aria-label="Loading Slack channels" className="flex flex-col gap-2">
          <Skeleton />
          <span className="sr-only">Loading Slack channels…</span>
        </div>
      ) : (
        <div className="flex flex-col gap-2">
          <Field id="coach-slack-channel-picker" label="Slack channel" required>
            <SlackChannelPicker
              id="coach-slack-channel-picker"
              items={availableChoices ?? []}
              value={channelId || null}
              placeholder="Search Slack channels…"
              disabled={submitting}
              onPick={item => {
                setChannelId(item.conversationId);
                setChannelLabel(slackChannelLabel(item.title));
                setError(null);
              }}
            />
          </Field>
          <div className="flex justify-start">
            <Button variant="ghost" size="sm" onClick={() => setManual(true)}>
              Use a channel ID instead
            </Button>
          </div>
        </div>
      )}

      {checkingChannel && <p className="text-xs text-muted-foreground">Checking channel availability…</p>}
      {channelCheckFailed && (
        <p className="text-xs text-destructive">
          Could not verify that channel. Make sure your Slack account is linked and has access.
        </p>
      )}
      {alreadyAttachedHere && <p className="text-xs text-success">{agentName} is already connected to this channel.</p>}
      {occupiedByOther && (
        <p className="text-xs text-warning">
          Another agent is currently attached to this channel. Connecting will switch it to {agentName}.
        </p>
      )}
      {error && <p className="text-xs text-destructive">{error}</p>}

      <div className="flex items-center justify-between gap-2 pt-1">
        <Button variant="ghost" size="sm" onClick={onOpenSettings}>
          Full Slack settings
        </Button>
        <Button
          variant="default"
          size="sm"
          disabled={!validChannel || !channelStatus || alreadyAttachedHere || checkingChannel || submitting}
          onClick={() => void handleConnect()}
        >
          {submitting ? 'Connecting…' : channelLabel ? `Connect #${channelLabel}` : 'Connect channel'}
        </Button>
      </div>
    </div>
  );
}
