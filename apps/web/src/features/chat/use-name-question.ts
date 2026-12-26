import { useEffect, useRef, useState } from 'react';
import { useLocation } from '@tanstack/react-router';

const typingPause = 3000;
const attempts = 3;
const squash = (text: string | null | undefined) => (text ?? '').replace(/[\s\u200b\ufeff]+/g, '');
const shown = (selector: string) =>
  Array.from(document.querySelectorAll(selector)).some(element => element.getClientRects().length > 0);

export function useNameQuestion({
  home,
  waiting,
  held,
  ask,
}: {
  home: string;
  waiting: boolean;
  held: () => boolean;
  ask: (prompt: string | undefined, free: () => boolean) => Promise<void>;
}) {
  const pathname = useLocation({ select: location => location.pathname });
  const search = useLocation({ select: location => location.searchStr });
  const prompt = useLocation({ select: location => location.state.firstChat?.prompt });
  const [visit, setVisit] = useState<{ direct: boolean; prompt: string | undefined } | null>(null);
  const atHome = pathname === home;
  if (!atHome && visit) setVisit(null);
  else if (atHome && (!visit || (search && !visit.direct) || (prompt && prompt !== visit.prompt)))
    setVisit({ direct: !!search || !!visit?.direct, prompt: prompt ?? visit?.prompt });
  const latest = useRef({ held, ask });
  latest.current = { held, ask };
  const active = waiting && !!visit && !visit.direct;
  const draft = visit?.prompt;
  useEffect(() => {
    if (!active) return;
    let typedAt = 0;
    let touched = false;
    let asking = false;
    let tries = 0;
    const typed = () => {
      typedAt = Date.now();
    };
    const attached = (event: Event) => {
      if (event.type === 'change' && !(event.target instanceof HTMLInputElement && event.target.type === 'file'))
        return;
      touched = true;
    };
    const free = () => {
      const composer = document.querySelector('[aria-label="Message composer"] [role="textbox"]');
      const text = squash(composer?.textContent);
      return (
        document.visibilityState === 'visible' &&
        !touched &&
        Date.now() - typedAt > typingPause &&
        !document.getElementById('tf-early') &&
        !!composer &&
        (!text || text === squash(draft)) &&
        !shown('[role="dialog"],[role="menu"],[role="listbox"]')
      );
    };
    const attempt = () => {
      if (asking || tries >= attempts || latest.current.held() || !free()) return;
      asking = true;
      tries += 1;
      void latest.current.ask(draft, free).finally(() => {
        asking = false;
      });
    };
    document.addEventListener('beforeinput', typed, true);
    document.addEventListener('keydown', typed, true);
    for (const kind of ['change', 'paste', 'drop']) document.addEventListener(kind, attached, true);
    const timer = window.setInterval(attempt, 400);
    attempt();
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('beforeinput', typed, true);
      document.removeEventListener('keydown', typed, true);
      for (const kind of ['change', 'paste', 'drop']) document.removeEventListener(kind, attached, true);
    };
  }, [active, draft]);
}
