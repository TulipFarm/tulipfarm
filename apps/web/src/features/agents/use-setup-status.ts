import { useEffect, useRef, useState } from 'react';
import type { AgentSetupReceipt } from '@tulipfarm/agents/setup-contracts';
import { useFeatureRead } from '@/lib/query';
import type { agentApi } from './api';

const checkTimeoutMs = 5000;
const pollMs = 1000;
const recheckMs = 3000;
const slowCheckMs = 5000;
const slowAfterMs = 30_000;
const stopAfterMs = 10 * 60_000;

export function useSetupStatus({
  api,
  agentId,
  commandId,
  enabled,
}: {
  api: ReturnType<typeof agentApi>;
  agentId: string;
  commandId: string | null;
  enabled: boolean;
}) {
  const [slowCommand, setSlowCommand] = useState<string | null>(null);
  const [stoppedCommand, setStoppedCommand] = useState<string | null>(null);
  const late = slowCommand === commandId;
  const stopped = stoppedCommand === commandId;
  const read = useFeatureRead({
    key: ['agents', 'setup-command', agentId, commandId],
    enabled,
    load: (signal: AbortSignal) => {
      if (!commandId) throw new Error('No setup command selected');
      return api.setupCommand(commandId, AbortSignal.any([signal, AbortSignal.timeout(checkTimeoutMs)]));
    },
    pollWhile: (receipt: AgentSetupReceipt) => receipt.status === 'preparing',
    interval: late ? slowCheckMs : pollMs,
    maxChecks: 60,
  });
  const { state } = read;
  const waiting =
    enabled && state.kind !== 'unavailable' && (state.kind !== 'ready' || state.data.status === 'preparing');
  const check = useRef(read.check);
  check.current = read.check;
  useEffect(() => {
    if (!waiting) return;
    const slow = setTimeout(() => setSlowCommand(commandId), slowAfterMs);
    const stop = setTimeout(() => setStoppedCommand(commandId), stopAfterMs);
    return () => {
      clearTimeout(slow);
      clearTimeout(stop);
    };
  }, [waiting, commandId]);
  useEffect(() => {
    if (!waiting || stopped) return;
    const timer = setInterval(
      () => {
        if (document.visibilityState !== 'hidden') void check.current();
      },
      late ? slowCheckMs : recheckMs,
    );
    return () => clearInterval(timer);
  }, [waiting, stopped, late]);
  return {
    state,
    refresh: read.refresh,
    waiting,
    slow: waiting && late,
    stopped: waiting && (stopped || read.delayed),
  };
}
