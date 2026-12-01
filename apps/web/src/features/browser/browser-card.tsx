import { useEffect, useMemo, useRef } from 'react';
import { GlobeIcon } from '@tulipfarm/icons';
import { Button } from '@tulipfarm/sprout/button';
import { useCanvas } from '@/features/chat/canvas-state';
import type { ConversationMessage } from '@/features/chat/conversation-api';
import { outcomeSaved, succeeded } from '@/features/chat/live-tools';
import { browserApi } from './api';
import { isBrowserTool, liveBrowserCanvasId } from './live-browser';

const checkEveryMs = 1_500;

function useShowBrowser(workspaceId: string, chatId: string) {
  const canvas = useCanvas();
  return () =>
    canvas.show({
      id: liveBrowserCanvasId(chatId),
      title: 'Browser',
      content: { kind: 'live-browser', workspaceId, chatId },
    });
}

export function useLiveBrowserOpening(
  workspaceId: string,
  chatId: string,
  tools: ConversationMessage['tools'],
  enabled: boolean,
) {
  const show = useShowBrowser(workspaceId, chatId);
  const api = useMemo(() => browserApi(workspaceId, { kind: 'chat', chatId }), [workspaceId, chatId]);
  const opened = useRef<string | null>(null);
  const wasActive = useRef(false);
  const active = enabled && tools.some(tool => isBrowserTool(tool.tool) && !outcomeSaved(tool));
  const handoff =
    enabled && tools.some(tool => tool.tool === 'browser.handoff' && succeeded(tool) && !tool.browserNotOpened);
  useEffect(() => {
    if (opened.current === chatId) return;
    if (handoff) {
      opened.current = chatId;
      show();
      return;
    }
    const finalCheck = !active && wasActive.current;
    wasActive.current = active;
    if (!active && !finalCheck) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const check = () =>
      api.state(controller.signal).then(
        state => {
          if (controller.signal.aborted || opened.current === chatId) return;
          if (state) {
            opened.current = chatId;
            show();
          } else if (active) timer = setTimeout(check, checkEveryMs);
        },
        () => {
          if (!controller.signal.aborted && active) timer = setTimeout(check, checkEveryMs);
        },
      );
    void check();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, handoff, chatId, api]);
}

export function usedBrowser(tools: ConversationMessage['tools']) {
  return tools.some(tool => isBrowserTool(tool.tool) && outcomeSaved(tool) && !tool.browserNotOpened);
}

export function BrowserActivityCard({ workspaceId, chatId }: { workspaceId: string; chatId: string }) {
  const show = useShowBrowser(workspaceId, chatId);
  return (
    <Button variant="outline" size="sm" onClick={show}>
      <GlobeIcon size="sm" aria-hidden="true" />
      Show the browser
    </Button>
  );
}
