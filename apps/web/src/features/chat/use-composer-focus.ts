import { useEffect, useRef, type RefObject } from 'react';
import { handleComposerSlash } from './composer-focus';

export function useComposerFocus(input: RefObject<{ focus: () => void } | null>, enabled: boolean, chatKey: string) {
  useEffect(() => {
    if (!enabled) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (document.querySelector('[role="dialog"][data-open], [role="alertdialog"][data-open]')) return;
      handleComposerSlash(event, () => input.current?.focus());
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [enabled, input]);
  const focusedKey = useRef<string | null>(null);
  useEffect(() => {
    if (!enabled || focusedKey.current === chatKey) return;
    focusedKey.current = chatKey;
    input.current?.focus();
  }, [enabled, chatKey, input]);
}
