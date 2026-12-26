import { useMemo } from 'react';
import { useSidebar } from '@tulipfarm/sprout/sidebar';
import { conversationApi } from '@/features/chat/conversation-api';
import { useConversationList } from '@/features/chat/queries';
import { OngoingAgentsSidebar } from './ongoing-agents-sidebar';

export function WorkspaceSidebarContent({
  workspaceId,
  workspaceSlug,
  workspaceReady,
}: {
  workspaceId: string;
  workspaceSlug: string;
  workspaceReady: boolean;
}) {
  const { isMobile, state: sidebarState } = useSidebar();
  const expandedSidebar = isMobile || sidebarState === 'expanded';
  const sidebarActive = workspaceReady && expandedSidebar;
  const conversations = useMemo(() => conversationApi(workspaceId, () => {}), [workspaceId]);

  const activeChatsRead = useConversationList(conversations, false, '', 1, null, null, 'all', sidebarActive);

  if (!sidebarActive) return null;

  return (
    <div data-sidebar-redesign="true">
      <OngoingAgentsSidebar
        workspaceId={workspaceId}
        workspaceSlug={workspaceSlug}
        enabled={sidebarActive}
        conversations={conversations}
        chats={activeChatsRead.state.kind === 'ready' ? activeChatsRead.state.data.chats : []}
        hasOlderChats={activeChatsRead.state.kind === 'ready' && activeChatsRead.state.data.nextCursor !== null}
        chatsLoading={activeChatsRead.state.kind === 'loading'}
        chatsError={activeChatsRead.state.kind === 'error' || activeChatsRead.state.kind === 'unavailable'}
        onRetryChats={() => void activeChatsRead.refresh()}
      />
    </div>
  );
}
