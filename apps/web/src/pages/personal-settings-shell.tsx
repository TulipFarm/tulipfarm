import { useEffect, useMemo, useState, type ComponentProps, type CSSProperties } from 'react';
import {
  BellIcon,
  BoxIcon,
  ChartBarIcon,
  ChevronLeftIcon,
  ChevronUpIcon,
  CodeIcon,
  CpuIcon,
  KeyIcon,
  LogoutIcon,
  MonitorIcon,
  MoonIcon,
  SettingsIcon,
  ShareIcon,
  HistoryIcon,
  SidebarLeftIcon,
  SlidersIcon,
  SparklesIcon,
  SunIcon,
  TerminalIcon,
  UserCircleIcon,
  UsersIcon,
} from '@tulipfarm/icons';
import { Link, Outlet, useLocation } from '@tanstack/react-router';
import { EntityAvatar } from '@tulipfarm/sprout/avatar';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from '@tulipfarm/sprout/dropdown-menu';
import { PageChromeContext } from '@tulipfarm/sprout/page-header';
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
  SidebarProvider,
  SidebarTrigger,
  useSidebar,
} from '@tulipfarm/sprout/sidebar';
import { Toaster } from '@tulipfarm/sprout/toast';
import { TooltipProvider } from '@tulipfarm/sprout/tooltip';
import { personalSettingsRoute } from '@/router';
import { setFlagWorkspace, useFlag } from '@/lib/feature-flags';
import { workspacePageScroller } from '@/lib/page-scroller';
import { readTheme, saveTheme, type Theme } from '@/lib/theme';

const navigationCookie = 'sidebar_state';

function savedNavigationOpen() {
  const saved = document.cookie
    .split('; ')
    .find(cookie => cookie.startsWith(`${navigationCookie}=`))
    ?.split('=')[1];
  return saved !== 'false';
}

function saveNavigationOpen(open: boolean) {
  document.cookie = `${navigationCookie}=${open}; path=/; max-age=${60 * 60 * 24 * 365}; SameSite=Lax`;
}

function MenuAvatar({ seed, name, image, size = 'md', shape = 'circle' }: ComponentProps<typeof EntityAvatar>) {
  return (
    <span
      aria-hidden="true"
      className="menu-avatar"
      style={{ '--menu-avatar-initial': JSON.stringify(name.trim().charAt(0).toUpperCase() || '?') } as CSSProperties}
    >
      <EntityAvatar seed={seed} name={name} image={image} size={size} shape={shape} />
    </span>
  );
}

const themeOptions: { value: Theme; label: string; icon: typeof SunIcon }[] = [
  { value: 'system', label: 'System', icon: MonitorIcon },
  { value: 'light', label: 'Light', icon: SunIcon },
  { value: 'dim', label: 'Dim', icon: MoonIcon },
  { value: 'dark', label: 'Dark', icon: MoonIcon },
];

function PersonalProfileMenu() {
  const { user } = personalSettingsRoute.useRouteContext();
  const name = user.name || user.email;
  const [theme, setTheme] = useState<Theme>(readTheme);
  const { setOpenMobile } = useSidebar();
  const destination = useLocation({ select: location => location.href });
  return (
    <DropdownMenu
      onOpenChange={open => {
        if (open) setTheme(readTheme());
      }}
    >
      <DropdownMenuTrigger
        aria-label={`${name}, account menu`}
        render={
          <SidebarMenuButton
            tooltip="Account"
            icon={<MenuAvatar seed={user.id} name={name} image={user.image} size="sm" />}
            badge={<ChevronUpIcon size="xs" aria-hidden="true" />}
          />
        }
      >
        {name}
      </DropdownMenuTrigger>
      <DropdownMenuContent size="menu" side="top">
        <DropdownMenuGroup>
          <DropdownMenuLabel>
            <span className="block truncate">{user.email}</span>
          </DropdownMenuLabel>
          <DropdownMenuItem render={<Link to="/p/settings" />} onClick={() => setOpenMobile(false)}>
            <UserCircleIcon size="sm" aria-hidden="true" />
            Profile
          </DropdownMenuItem>
        </DropdownMenuGroup>
        <DropdownMenuSeparator />
        <DropdownMenuSub>
          <DropdownMenuSubTrigger>
            <MonitorIcon size="sm" aria-hidden="true" />
            Theme
          </DropdownMenuSubTrigger>
          <DropdownMenuSubContent>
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
                  <Icon size={14} aria-hidden="true" />
                  {label}
                </DropdownMenuRadioItem>
              ))}
            </DropdownMenuRadioGroup>
          </DropdownMenuSubContent>
        </DropdownMenuSub>
        <DropdownMenuSeparator />
        <DropdownMenuItem
          render={<Link to="/logout" search={{ redirect: destination }} />}
          onClick={() => setOpenMobile(false)}
        >
          <LogoutIcon size="sm" aria-hidden="true" />
          Log out
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

const workspaceNavItems = [
  { label: 'General', to: '/$workspaceSlug/settings', icon: SettingsIcon },
  { label: 'Members & teams', to: '/$workspaceSlug/members', icon: UsersIcon },
  { label: 'Permissions & sharing', to: '/$workspaceSlug/settings/sharing', icon: ShareIcon },
  { label: 'Audit History', to: '/$workspaceSlug/settings/audit', icon: HistoryIcon },
  { label: 'Models', to: '/$workspaceSlug/settings/models', icon: CpuIcon },
  { label: 'Sandbox', to: '/$workspaceSlug/settings/sandbox', icon: BoxIcon },
  { label: 'Usage', to: '/$workspaceSlug/settings/usage', icon: ChartBarIcon },
  { label: 'API and MCP', to: '/$workspaceSlug/settings/api', icon: CodeIcon },
] as const;

function PersonalSettingsNavigation() {
  const { activeWorkspace } = personalSettingsRoute.useRouteContext();
  const pathname = useLocation({ select: location => location.pathname.replace(/\/$/, '') });
  const { setOpenMobile } = useSidebar();
  const codeSessionsVisible = useFlag('code-sessions');
  const externalAccessVisible = useFlag('external-access');
  const onAppearance = pathname === '/p/settings/appearance';
  const onProfile = !onAppearance;
  const backLabel = activeWorkspace ? `Back to ${activeWorkspace.name}` : 'Back to TulipFarm';

  useEffect(() => {
    if (activeWorkspace?.slug) setFlagWorkspace(activeWorkspace.slug);
  }, [activeWorkspace?.slug]);

  return (
    <Sidebar collapsible="icon" label="Settings">
      <>
        <SidebarHeader>
          <SidebarMenu>
            <SidebarMenuItem>
              <SidebarMenuButton
                nativeButton={false}
                render={
                  activeWorkspace ? (
                    <Link to="/$workspaceSlug" params={{ workspaceSlug: activeWorkspace.slug }} />
                  ) : (
                    <Link to="/" />
                  )
                }
                icon={<ChevronLeftIcon size="md" aria-hidden="true" />}
                tooltip={backLabel}
                onClick={() => setOpenMobile(false)}
              >
                {backLabel}
              </SidebarMenuButton>
            </SidebarMenuItem>
          </SidebarMenu>
        </SidebarHeader>
        <SidebarContent>
          <nav aria-label="Settings">
            <SidebarGroup>
              <SidebarGroupLabel>
                <span className="flex w-full items-center justify-between gap-2">
                  <span>Account</span>
                  <span className="truncate font-normal opacity-70">All workspaces</span>
                </span>
              </SidebarGroupLabel>
              <SidebarMenu>
                <SidebarMenuItem>
                  <SidebarMenuButton
                    icon={<UserCircleIcon size="md" aria-hidden="true" />}
                    tooltip="Profile"
                    isActive={onProfile}
                    aria-current={onProfile ? 'page' : undefined}
                    nativeButton={false}
                    render={<Link to="/p/settings" />}
                    onClick={() => setOpenMobile(false)}
                  >
                    Profile
                  </SidebarMenuButton>
                </SidebarMenuItem>
                <SidebarMenuItem>
                  <SidebarMenuButton
                    icon={<SlidersIcon size="md" aria-hidden="true" />}
                    tooltip="Appearance"
                    isActive={onAppearance}
                    aria-current={onAppearance ? 'page' : undefined}
                    nativeButton={false}
                    render={<Link to="/p/settings/appearance" />}
                    onClick={() => setOpenMobile(false)}
                  >
                    Appearance
                  </SidebarMenuButton>
                </SidebarMenuItem>
              </SidebarMenu>
            </SidebarGroup>
            {activeWorkspace && (
              <>
                <SidebarGroup>
                  <SidebarGroupLabel>
                    <span className="flex w-full items-center justify-between gap-2">
                      <span>My settings</span>
                      <span className="truncate font-normal opacity-70">{activeWorkspace.name}</span>
                    </span>
                  </SidebarGroupLabel>
                  <SidebarMenu>
                    <SidebarMenuItem>
                      <SidebarMenuButton
                        icon={<SparklesIcon size="md" aria-hidden="true" />}
                        tooltip="Assistant & memory"
                        nativeButton={false}
                        render={
                          <Link
                            to="/$workspaceSlug/settings/assistant"
                            params={{ workspaceSlug: activeWorkspace.slug }}
                          />
                        }
                        onClick={() => setOpenMobile(false)}
                      >
                        Assistant & memory
                      </SidebarMenuButton>
                    </SidebarMenuItem>
                    <SidebarMenuItem>
                      <SidebarMenuButton
                        icon={<BellIcon size="md" aria-hidden="true" />}
                        tooltip="Notifications"
                        nativeButton={false}
                        render={
                          <Link
                            to="/$workspaceSlug/settings/notifications"
                            params={{ workspaceSlug: activeWorkspace.slug }}
                          />
                        }
                        onClick={() => setOpenMobile(false)}
                      >
                        Notifications
                      </SidebarMenuButton>
                    </SidebarMenuItem>
                    {codeSessionsVisible && (
                      <SidebarMenuItem>
                        <SidebarMenuButton
                          icon={<TerminalIcon size="md" aria-hidden="true" />}
                          tooltip="Code"
                          nativeButton={false}
                          render={
                            <Link to="/$workspaceSlug/settings/code" params={{ workspaceSlug: activeWorkspace.slug }} />
                          }
                          onClick={() => setOpenMobile(false)}
                        >
                          Code
                        </SidebarMenuButton>
                      </SidebarMenuItem>
                    )}
                    <SidebarMenuItem>
                      <SidebarMenuButton
                        icon={<KeyIcon size="md" aria-hidden="true" />}
                        tooltip="Credentials"
                        nativeButton={false}
                        render={
                          <Link
                            to="/$workspaceSlug/settings/credentials"
                            params={{ workspaceSlug: activeWorkspace.slug }}
                          />
                        }
                        onClick={() => setOpenMobile(false)}
                      >
                        Credentials
                      </SidebarMenuButton>
                    </SidebarMenuItem>
                  </SidebarMenu>
                </SidebarGroup>
                <SidebarGroup>
                  <SidebarGroupLabel>
                    <span className="flex w-full items-center justify-between gap-2">
                      <span className="truncate">{activeWorkspace.name}</span>
                      <span className="shrink-0 font-normal opacity-70">Shared</span>
                    </span>
                  </SidebarGroupLabel>
                  <SidebarMenu>
                    {workspaceNavItems
                      .filter(item => item.to !== '/$workspaceSlug/settings/api' || externalAccessVisible)
                      .map(({ label, to, icon: Icon }) => (
                        <SidebarMenuItem key={to}>
                          <SidebarMenuButton
                            icon={<Icon size="md" aria-hidden="true" />}
                            tooltip={label}
                            nativeButton={false}
                            render={<Link to={to} params={{ workspaceSlug: activeWorkspace.slug }} />}
                            onClick={() => setOpenMobile(false)}
                          >
                            {label}
                          </SidebarMenuButton>
                        </SidebarMenuItem>
                      ))}
                  </SidebarMenu>
                </SidebarGroup>
              </>
            )}
          </nav>
        </SidebarContent>
        <SidebarFooter>
          <SidebarMenu>
            <SidebarMenuItem>
              <PersonalProfileMenu />
            </SidebarMenuItem>
          </SidebarMenu>
        </SidebarFooter>
      </>
    </Sidebar>
  );
}

export function PersonalSettingsShell() {
  const [navigationOpen, setNavigationOpen] = useState(savedNavigationOpen);
  const [headerElement, setHeaderElement] = useState<HTMLDivElement | null>(null);
  const [actionsElement, setActionsElement] = useState<HTMLDivElement | null>(null);
  const chrome = useMemo(
    () => ({ title: headerElement, actions: actionsElement, documentTitle: (title: string) => `${title} · TulipFarm` }),
    [headerElement, actionsElement],
  );

  return (
    <TooltipProvider>
      <PageChromeContext.Provider value={chrome}>
        <SidebarProvider
          open={navigationOpen}
          onOpenChange={open => {
            setNavigationOpen(open);
            saveNavigationOpen(open);
          }}
        >
          <PersonalSettingsNavigation />
          <main
            id="personal-settings-main-content"
            tabIndex={-1}
            className="relative flex min-w-0 flex-1 flex-col overflow-hidden bg-background focus:outline-none"
          >
            <header
              aria-label="Account settings header"
              className="group/header @container flex h-(--sprout-bar-height) shrink-0 items-center gap-2 border-b px-3"
            >
              <SidebarTrigger>
                <SidebarLeftIcon size="md" aria-hidden="true" />
              </SidebarTrigger>
              <div ref={setHeaderElement} className="flex min-w-0 flex-1 items-center gap-2" />
              <div ref={setActionsElement} className="flex shrink-0 items-center gap-2" />
            </header>
            <div
              data-scroll-restoration-id={workspacePageScroller}
              data-viewport-content=""
              data-settings-viewport=""
              className="flex min-h-0 flex-1 flex-col overflow-y-auto"
            >
              <Outlet />
            </div>
          </main>
        </SidebarProvider>
        <Toaster />
      </PageChromeContext.Provider>
    </TooltipProvider>
  );
}
