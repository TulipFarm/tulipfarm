import { useCallback, useEffect, useRef, useState } from 'react';
import { Link, useNavigate, useSearch } from '@tanstack/react-router';
import { SidebarLeftIcon } from '@tulipfarm/icons';
import { Button } from '@tulipfarm/sprout/button';
import { SidebarProvider, SidebarTrigger } from '@tulipfarm/sprout/sidebar';
import { TooltipProvider } from '@tulipfarm/sprout/tooltip';
import { PublicAuthQueryProvider } from '@/features/auth/public-query';
import { HelloChat } from '@/features/hello/hello-chat';
import { HelloSidebar } from '@/features/hello/hello-sidebar';
import { clearHelloChat, persistCurrentHelloForSignup, resetHelloDevState } from '@/features/hello/hello-storage';

export function HelloPage() {
  const { prompt } = useSearch({ from: '/hello' });
  const navigate = useNavigate({ from: '/hello' });
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [resetKey, setResetKey] = useState(0);
  const [hasMessages, setHasMessages] = useState(false);
  const [initialPrompt, setInitialPrompt] = useState<string | null>(() => prompt ?? null);
  const [queuedPrompt, setQueuedPrompt] = useState<string | null>(null);
  const lastSearchPrompt = useRef<string | null>(prompt ?? null);

  useEffect(() => {
    document.title = 'TulipFarm';
  }, []);

  useEffect(() => {
    if (!prompt) return;
    if (lastSearchPrompt.current !== prompt) {
      lastSearchPrompt.current = prompt;
      clearHelloChat();
      setHasMessages(false);
      setQueuedPrompt(null);
      setInitialPrompt(prompt);
      setResetKey(value => value + 1);
    }
    void navigate({ search: {}, replace: true });
  }, [navigate, prompt]);

  const handleNewChat = useCallback(() => {
    clearHelloChat();
    setHasMessages(false);
    setInitialPrompt(null);
    setQueuedPrompt(null);
    setResetKey(value => value + 1);
  }, []);

  const handleDevClear = useCallback(() => {
    resetHelloDevState();
    setHasMessages(false);
    setInitialPrompt(null);
    setQueuedPrompt(null);
    setResetKey(value => value + 1);
  }, []);

  const handleQueuedPromptHandled = useCallback(() => setQueuedPrompt(null), []);

  return (
    <PublicAuthQueryProvider>
      <TooltipProvider>
        <div className="workspace-viewport grid h-svh grid-rows-1 overflow-hidden">
          <a href="#hello-main-content" className="skip-to-content">
            Skip to content
          </a>
          <SidebarProvider open={sidebarOpen} onOpenChange={setSidebarOpen}>
            <HelloSidebar hasMessages={hasMessages} onNewChat={handleNewChat} onSelectPrompt={setQueuedPrompt} />
            <main
              id="hello-main-content"
              tabIndex={-1}
              className="relative flex min-w-0 flex-1 flex-col overflow-hidden bg-background focus:outline-none"
            >
              <header
                aria-label="Workspace header"
                className="group/header @container flex h-(--sprout-bar-height) shrink-0 items-center gap-2 border-b px-3"
              >
                <SidebarTrigger>
                  <SidebarLeftIcon size="md" aria-hidden="true" />
                </SidebarTrigger>
                <div className="flex min-w-0 flex-1 items-center gap-2">
                  {!sidebarOpen && <span className="truncate text-sm font-medium text-foreground">TulipFarm</span>}
                </div>
                <div className="flex shrink-0 items-center gap-2">
                  {import.meta.env.DEV && (
                    <Button type="button" variant="ghost" size="sm" onClick={handleDevClear}>
                      Clear chat
                    </Button>
                  )}
                  <Button
                    variant="outline"
                    size="sm"
                    nativeButton={false}
                    render={<Link to="/login" search={{ redirect: '/' }} />}
                  >
                    Log in
                  </Button>
                  <Button
                    size="sm"
                    nativeButton={false}
                    render={<Link to="/register" search={{ redirect: '/' }} />}
                    onClick={persistCurrentHelloForSignup}
                  >
                    Sign up for free
                  </Button>
                </div>
              </header>
              <HelloChat
                key={resetKey}
                resetKey={resetKey}
                initialPrompt={initialPrompt}
                queuedPrompt={queuedPrompt}
                onQueuedPromptHandled={handleQueuedPromptHandled}
                onHasMessagesChange={setHasMessages}
              />
            </main>
          </SidebarProvider>
        </div>
      </TooltipProvider>
    </PublicAuthQueryProvider>
  );
}
