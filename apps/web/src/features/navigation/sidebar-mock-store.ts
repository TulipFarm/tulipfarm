import { useSyncExternalStore } from 'react';
import {
  initialAgents,
  initialChats,
  initialProjects,
  type MockAgent,
  type MockChat,
  type MockProject,
  type MockScenario,
  type SidebarArchiveFilter,
  type SidebarGroupBy,
  type SidebarItemFilters,
  type SidebarOrderBy,
} from './sidebar-mock-data';

export interface SidebarMockState {
  projects: MockProject[];
  agents: MockAgent[];
  chats: MockChat[];
  activeChatId: string;
  activeProjectId: string | null;
  groupBy: SidebarGroupBy;
  orderBy: SidebarOrderBy;
  archiveFilter: SidebarArchiveFilter;
  itemFilters: SidebarItemFilters;
  searchQuery: string;
  searchOpen: boolean;
  creatingProject: boolean;
  scenario: MockScenario;
}

function initialChatFromUrl() {
  if (typeof window === 'undefined') return null;
  const chatId = new URLSearchParams(window.location.search).get('chat');
  if (!chatId) return null;
  return initialChats.find(chat => chat.id === chatId) ?? null;
}

function createInitialState(): SidebarMockState {
  const fromUrl = initialChatFromUrl();
  return {
    projects: initialProjects.map(project => ({ ...project })),
    agents: initialAgents.map(agent => ({ ...agent })),
    chats: initialChats.map(chat => ({ ...chat })),
    activeChatId: fromUrl?.id ?? 'chat-new-q4',
    activeProjectId: fromUrl ? fromUrl.projectId : 'proj-q4',
    groupBy: 'project',
    orderBy: 'updated',
    archiveFilter: 'hide-archived',
    itemFilters: {
      chats: true,
      agentChats: true,
      agentRuns: false,
      workflowRuns: false,
    },
    searchQuery: '',
    searchOpen: false,
    creatingProject: false,
    scenario: 'ready',
  };
}

let state: SidebarMockState = createInitialState();
const listeners = new Set<() => void>();

function emit() {
  for (const listener of listeners) listener();
}

function update(updater: (current: SidebarMockState) => SidebarMockState) {
  state = updater(state);
  emit();
}

export function useSidebarMockState() {
  return useSyncExternalStore(
    listener => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => state,
    () => state,
  );
}

let createdCounter = 1;

export const sidebarMockActions = {
  selectChat(chatId: string) {
    update(current => {
      const target = current.chats.find(chat => chat.id === chatId);
      return {
        ...current,
        activeChatId: chatId,
        activeProjectId: target?.projectId ?? null,
      };
    });
  },
  togglePin(chatId: string) {
    update(current => ({
      ...current,
      chats: current.chats.map(chat => (chat.id === chatId ? { ...chat, pinned: !chat.pinned } : chat)),
    }));
  },
  toggleArchive(chatId: string) {
    update(current => ({
      ...current,
      chats: current.chats.map(chat => (chat.id === chatId ? { ...chat, archived: !chat.archived } : chat)),
    }));
  },
  renameChat(chatId: string, title: string) {
    const trimmed = title.trim();
    if (!trimmed) return;
    update(current => ({
      ...current,
      chats: current.chats.map(chat => (chat.id === chatId ? { ...chat, title: trimmed, isNewDraft: false } : chat)),
    }));
  },
  createProject(name: string) {
    const trimmed = name.trim();
    if (!trimmed) return;
    const projectId = `proj-custom-${createdCounter++}`;
    const draftId = `chat-draft-${createdCounter++}`;
    const newProject: MockProject = { id: projectId, name: trimmed };
    const newChat: MockChat = {
      id: draftId,
      title: 'New chat',
      projectId,
      agentId: null,
      updatedLabel: 'now',
      updatedMinutesAgo: 0,
      manualOrder: -createdCounter,
      pinned: false,
      archived: false,
      isNewDraft: true,
    };
    update(current => ({
      ...current,
      projects: [newProject, ...current.projects],
      chats: [newChat, ...current.chats],
      activeChatId: draftId,
      activeProjectId: projectId,
      creatingProject: false,
    }));
  },
  createChatInProject(projectId: string) {
    const draftId = `chat-draft-${createdCounter++}`;
    const newChat: MockChat = {
      id: draftId,
      title: 'New chat',
      projectId,
      agentId: null,
      updatedLabel: 'now',
      updatedMinutesAgo: 0,
      manualOrder: -createdCounter,
      pinned: false,
      archived: false,
      isNewDraft: true,
    };
    update(current => ({
      ...current,
      chats: [newChat, ...current.chats],
      activeChatId: draftId,
      activeProjectId: projectId,
    }));
  },
  createAgentChat(agentId: string) {
    const draftId = `chat-agent-draft-${createdCounter++}`;
    const newChat: MockChat = {
      id: draftId,
      title: 'New agent chat',
      projectId: null,
      agentId,
      updatedLabel: 'now',
      updatedMinutesAgo: 0,
      manualOrder: -createdCounter,
      pinned: false,
      archived: false,
      isNewDraft: true,
    };
    update(current => ({
      ...current,
      chats: [newChat, ...current.chats],
      activeChatId: draftId,
      activeProjectId: null,
    }));
  },
  setGroupBy(groupBy: SidebarGroupBy) {
    update(current => ({ ...current, groupBy }));
  },
  setOrderBy(orderBy: SidebarOrderBy) {
    update(current => ({ ...current, orderBy }));
  },
  setArchiveFilter(archiveFilter: SidebarArchiveFilter) {
    update(current => ({ ...current, archiveFilter }));
  },
  setItemFilter(key: keyof SidebarItemFilters, value: boolean) {
    update(current => ({
      ...current,
      itemFilters: { ...current.itemFilters, [key]: value },
    }));
  },
  setSearchOpen(searchOpen: boolean) {
    update(current => ({ ...current, searchOpen, searchQuery: searchOpen ? current.searchQuery : '' }));
  },
  setSearchQuery(searchQuery: string) {
    update(current => ({ ...current, searchQuery }));
  },
  setCreatingProject(creatingProject: boolean) {
    update(current => ({ ...current, creatingProject }));
  },
  setScenario(scenario: MockScenario) {
    update(current => ({ ...current, scenario }));
  },
  reset() {
    state = createInitialState();
    emit();
  },
};
