import { useState } from 'react';
import { Link } from '@tanstack/react-router';
import {
  AgentIcon,
  BookIcon,
  ChatIcon,
  ComposeIcon,
  MonitorIcon,
  MoonIcon,
  PlugIcon,
  SunIcon,
  WorkflowIcon,
} from '@tulipfarm/icons';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from '@tulipfarm/sprout/dropdown-menu';
import {
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarGroup,
  SidebarGroupLabel,
  SidebarHeader,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarSeparator,
  useSidebar,
} from '@tulipfarm/sprout/sidebar';
import { readTheme, saveTheme, type Theme } from '@/lib/theme';

const sidebarItems = [
  {
    id: 'agents',
    label: 'Agents',
    icon: AgentIcon,
    prompt: 'What kind of agents can I set up in TulipFarm?',
  },
  {
    id: 'workflows',
    label: 'Workflows',
    icon: WorkflowIcon,
    prompt: 'What can I automate with Workflows?',
  },
  {
    id: 'knowledge',
    label: 'Knowledge',
    icon: BookIcon,
    prompt: 'How does Knowledge work with docs and files in TulipFarm?',
  },
  {
    id: 'integrations',
    label: 'Integrations',
    icon: PlugIcon,
    prompt: 'What tools can I connect in Integrations, and what do they unlock?',
  },
] as const;

const themeOptions: { value: Theme; label: string; icon: typeof SunIcon }[] = [
  { value: 'system', label: 'System', icon: MonitorIcon },
  { value: 'light', label: 'Light', icon: SunIcon },
  { value: 'dim', label: 'Dim', icon: MoonIcon },
  { value: 'dark', label: 'Dark', icon: MoonIcon },
];

function ThemeMenuItem() {
  const [theme, setTheme] = useState<Theme>(readTheme);
  const current = themeOptions.find(item => item.value === theme) ?? themeOptions[0]!;
  const CurrentIcon = current.icon;
  return (
    <SidebarMenuItem>
      <DropdownMenu
        onOpenChange={open => {
          if (open) setTheme(readTheme());
        }}
      >
        <DropdownMenuTrigger
          render={
            <SidebarMenuButton
              tooltip="Theme"
              icon={<CurrentIcon size="lg" aria-hidden="true" />}
              badge={current.label}
            />
          }
        >
          Theme
        </DropdownMenuTrigger>
        <DropdownMenuContent size="menu" side="top" align="start">
          <DropdownMenuRadioGroup
            value={theme}
            onValueChange={value => {
              const option = themeOptions.find(item => item.value === value);
              if (!option) return;
              saveTheme(option.value);
              setTheme(option.value);
            }}
          >
            {themeOptions.map(({ value, label, icon: Icon }) => (
              <DropdownMenuRadioItem key={value} value={value}>
                <Icon size="sm" aria-hidden="true" />
                {label}
              </DropdownMenuRadioItem>
            ))}
          </DropdownMenuRadioGroup>
        </DropdownMenuContent>
      </DropdownMenu>
    </SidebarMenuItem>
  );
}

export function HelloSidebar({
  hasMessages,
  onNewChat,
  onSelectPrompt,
}: {
  hasMessages: boolean;
  onNewChat: () => void;
  onSelectPrompt: (prompt: string) => void;
}) {
  const { setOpenMobile } = useSidebar();
  return (
    <Sidebar collapsible="icon" label="TulipFarm">
      <>
        <SidebarHeader>
          <SidebarMenu>
            <SidebarMenuItem>
              <SidebarMenuButton
                nativeButton={false}
                render={<Link to="/hello" />}
                tooltip="TulipFarm"
                icon={<img src="/favicon.svg" alt="" aria-hidden="true" className="size-5 shrink-0" />}
                onClick={() => {
                  setOpenMobile(false);
                  onNewChat();
                }}
              >
                <span className="font-semibold tracking-tight">TulipFarm</span>
              </SidebarMenuButton>
            </SidebarMenuItem>
          </SidebarMenu>
        </SidebarHeader>
        <SidebarContent>
          <nav aria-label="Workspace navigation">
            <SidebarGroup>
              <SidebarMenu>
                <SidebarMenuItem>
                  <SidebarMenuButton
                    icon={<ComposeIcon size="lg" aria-hidden="true" />}
                    tooltip="New chat"
                    isActive={!hasMessages}
                    onClick={() => {
                      setOpenMobile(false);
                      onNewChat();
                    }}
                  >
                    New chat
                  </SidebarMenuButton>
                </SidebarMenuItem>
                {sidebarItems.map(item => {
                  const Icon = item.icon;
                  return (
                    <SidebarMenuItem key={item.id}>
                      <SidebarMenuButton
                        icon={<Icon size="lg" aria-hidden="true" />}
                        tooltip={item.label}
                        onClick={() => {
                          setOpenMobile(false);
                          onSelectPrompt(item.prompt);
                        }}
                      >
                        {item.label}
                      </SidebarMenuButton>
                    </SidebarMenuItem>
                  );
                })}
              </SidebarMenu>
            </SidebarGroup>
            {hasMessages && (
              <SidebarGroup>
                <SidebarGroupLabel>Recent chats</SidebarGroupLabel>
                <SidebarMenu>
                  <SidebarMenuItem>
                    <SidebarMenuButton
                      icon={<ChatIcon size="lg" aria-hidden="true" />}
                      tooltip="Bud"
                      isActive
                      aria-current="page"
                      onClick={() => setOpenMobile(false)}
                    >
                      Bud
                    </SidebarMenuButton>
                  </SidebarMenuItem>
                </SidebarMenu>
              </SidebarGroup>
            )}
          </nav>
        </SidebarContent>
        <SidebarFooter>
          <SidebarSeparator />
          <SidebarMenu>
            <ThemeMenuItem />
          </SidebarMenu>
        </SidebarFooter>
      </>
    </Sidebar>
  );
}
