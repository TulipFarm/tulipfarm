import type { RichTextEditorHandle } from '@tulipfarm/sprout/rich-text-editor';
import { useEffect, useRef, type RefObject } from 'react';
import { handleComposerSlash } from './composer-focus';

const editorFrames = 60;

export function useComposerFocus(input: RefObject<RichTextEditorHandle | null>, enabled: boolean, newChat: boolean) {
  useEffect(() => {
    if (!enabled) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (document.querySelector('[role="dialog"][data-open], [role="alertdialog"][data-open]')) return;
      handleComposerSlash(event, () => input.current?.focus());
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [enabled, input]);
  const focused = useRef(false);
  useEffect(() => {
    if (!newChat) focused.current = false;
    if (!enabled || !newChat || focused.current || window.matchMedia('(pointer: coarse)').matches) return;
    const before = document.activeElement;
    let frame = 0;
    const focus = (frames: number) => {
      const active = document.activeElement;
      const moved = active !== before && active !== document.body && !active?.matches('[data-slot="chat-title"]');
      if (!moved && !input.current?.editor() && frames > 1) {
        frame = requestAnimationFrame(() => focus(frames - 1));
        return;
      }
      focused.current = true;
      if (!moved) input.current?.focus();
    };
    focus(editorFrames);
    return () => cancelAnimationFrame(frame);
  }, [enabled, newChat, input]);
}
