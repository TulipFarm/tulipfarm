import { useEffect, useRef, type KeyboardEvent, type RefObject } from 'react';

export function isTypingTarget(target: EventTarget | null) {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  if (target instanceof HTMLTextAreaElement) return true;
  if (target instanceof HTMLInputElement) return target.type !== 'radio' && target.type !== 'checkbox';
  return false;
}

export function isActivelyTypingInComposer() {
  const active = document.activeElement;
  if (!(active instanceof HTMLElement)) return false;
  const composer = active.closest('[aria-label="Message composer"]');
  if (!composer) return false;
  if (active instanceof HTMLTextAreaElement || active instanceof HTMLInputElement) {
    return active.value.trim().length > 0;
  }
  return (active.textContent ?? '').replace(/\u200b/g, '').trim().length > 0;
}

function isInEmptyComposer(target: EventTarget | null) {
  if (!(target instanceof HTMLElement)) return false;
  const composer = target.closest('[aria-label="Message composer"]');
  if (!composer) return false;
  if (target instanceof HTMLTextAreaElement || target instanceof HTMLInputElement) {
    return target.value.trim().length === 0;
  }
  return (target.textContent ?? '').replace(/\u200b/g, '').trim().length === 0;
}

export function focusPrimaryQuestionControl(container: HTMLElement | null) {
  if (!container) return;
  const target = container.querySelector<HTMLElement>(
    'textarea:not(:disabled), input[role="combobox"]:not(:disabled), input[type="password"]:not(:disabled), input[type="text"]:not(:disabled), input[type="radio"]:checked:not(:disabled):not([aria-hidden="true"]), input[type="radio"]:not(:disabled):not([aria-hidden="true"]), input[type="checkbox"]:not(:disabled):not([aria-hidden="true"]), [role="radio"]:not([aria-disabled="true"]):not([aria-hidden="true"]), [role="checkbox"]:not([aria-disabled="true"]):not([aria-hidden="true"])',
  );
  target?.focus({ preventScroll: true });
}

export function useQuestionAutoFocus(
  containerRef: RefObject<HTMLElement | null>,
  active: boolean,
  focusRequest = 0,
  key?: string,
) {
  useEffect(() => {
    if (!active) return;
    if (focusRequest === 0 && isActivelyTypingInComposer()) return;
    const frame = requestAnimationFrame(() => focusPrimaryQuestionControl(containerRef.current));
    return () => cancelAnimationFrame(frame);
  }, [containerRef, active, focusRequest, key]);
}

export type QuestionKeyOptions = {
  containerRef: RefObject<HTMLElement | null>;
  disabled?: boolean | undefined;
  multiple?: boolean | undefined;
  optionIds?: readonly string[] | undefined;
  allowTextShortcut?: boolean | undefined;
  textMode?: boolean | undefined;
  allowEnterInCombobox?: boolean | undefined;
  onSelectOption?: ((id: string) => void) | undefined;
  onOpenText?: (() => void) | undefined;
  onExitText?: (() => void) | undefined;
  onCollapse?: (() => void) | undefined;
  onStep?: ((delta: -1 | 1) => void) | undefined;
  onSubmit?: (() => void) | undefined;
};

export function useQuestionKeyboardShortcuts(active: boolean, options: QuestionKeyOptions) {
  const optionsRef = useRef(options);
  optionsRef.current = options;

  useEffect(() => {
    if (!active) return;
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.defaultPrevented) return;
      const current = optionsRef.current;
      const container = current.containerRef.current;
      if (!container || container.getClientRects().length === 0) return;

      const target = event.target;
      const insideContainer = target instanceof Node && container.contains(target);
      if (!insideContainer) {
        const activeModal = document.querySelector('[role="dialog"][aria-modal="true"]');
        if (activeModal && !activeModal.contains(container)) return;
        if (isTypingTarget(target)) {
          if (
            event.key === 'ArrowUp' &&
            !event.metaKey &&
            !event.ctrlKey &&
            !event.altKey &&
            !event.shiftKey &&
            !event.isComposing &&
            isInEmptyComposer(target)
          ) {
            event.preventDefault();
            focusPrimaryQuestionControl(container);
          }
          return;
        }
      }

      handleNativeQuestionKeyDown(event, current, insideContainer);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [active]);
}

function handleNativeQuestionKeyDown(
  event: globalThis.KeyboardEvent,
  options: QuestionKeyOptions,
  insideContainer: boolean,
) {
  if (options.disabled || event.isComposing) return;
  const target = event.target;
  const typing = isTypingTarget(target);
  const submit = () => {
    if (options.onSubmit) {
      options.onSubmit();
      return;
    }
    options.containerRef.current?.querySelector('form')?.requestSubmit();
  };

  if (insideContainer && (event.metaKey || event.ctrlKey) && event.key === 'Enter') {
    event.preventDefault();
    submit();
    return;
  }

  if (
    insideContainer &&
    event.key === 'Enter' &&
    !event.shiftKey &&
    !event.altKey &&
    !event.ctrlKey &&
    !event.metaKey
  ) {
    if (target instanceof HTMLTextAreaElement) {
      event.preventDefault();
      submit();
      return;
    }
    if (target instanceof HTMLInputElement && (target.type === 'radio' || target.type === 'checkbox')) {
      event.preventDefault();
      submit();
      return;
    }
    if (
      target instanceof HTMLElement &&
      (target.getAttribute('role') === 'radio' || target.getAttribute('role') === 'checkbox')
    ) {
      event.preventDefault();
      submit();
      return;
    }
    if (
      target instanceof HTMLInputElement &&
      target.getAttribute('role') === 'combobox' &&
      target.getAttribute('aria-expanded') !== 'true' &&
      options.allowEnterInCombobox
    ) {
      event.preventDefault();
      submit();
      return;
    }
  }

  if (event.key === 'Escape' && !event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey) {
    if (target instanceof HTMLElement && target.getAttribute('aria-expanded') === 'true') return;
    if (options.textMode && options.onExitText) {
      event.preventDefault();
      options.onExitText();
      requestAnimationFrame(() => focusPrimaryQuestionControl(options.containerRef.current));
      return;
    }
    if (options.onCollapse) {
      event.preventDefault();
      options.onCollapse();
      return;
    }
  }

  if (options.onStep) {
    if (event.altKey && !event.metaKey && !event.ctrlKey && event.key === 'ArrowLeft') {
      event.preventDefault();
      options.onStep(-1);
      return;
    }
    if (event.altKey && !event.metaKey && !event.ctrlKey && event.key === 'ArrowRight') {
      event.preventDefault();
      options.onStep(1);
      return;
    }
    if (!typing && !event.metaKey && !event.ctrlKey && !event.altKey && event.key === '[') {
      event.preventDefault();
      options.onStep(-1);
      return;
    }
    if (!typing && !event.metaKey && !event.ctrlKey && !event.altKey && event.key === ']') {
      event.preventDefault();
      options.onStep(1);
      return;
    }
  }

  if (typing || event.metaKey || event.ctrlKey || event.altKey) return;

  if (!options.textMode && options.optionIds && options.optionIds.length > 0) {
    if (event.key >= '1' && event.key <= '9' && options.onSelectOption) {
      const optionIndex = Number(event.key) - 1;
      const chosenId = options.optionIds[optionIndex];
      if (chosenId) {
        event.preventDefault();
        options.onSelectOption(chosenId);
        const inputs = options.containerRef.current?.querySelectorAll<HTMLInputElement>(
          'input[type="radio"]:not(:disabled), input[type="checkbox"]:not(:disabled)',
        );
        inputs?.[optionIndex]?.focus({ preventScroll: true });
        return;
      }
    }

    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      if (options.multiple || !insideContainer) {
        const inputs = Array.from(
          options.containerRef.current?.querySelectorAll<HTMLInputElement>(
            'input[type="radio"]:not(:disabled), input[type="checkbox"]:not(:disabled)',
          ) ?? [],
        );
        if (inputs.length > 0) {
          const currentIndex = target instanceof HTMLInputElement ? inputs.indexOf(target) : -1;
          const delta = event.key === 'ArrowDown' ? 1 : -1;
          const nextIndex =
            currentIndex === -1
              ? delta === 1
                ? 0
                : inputs.length - 1
              : (currentIndex + delta + inputs.length) % inputs.length;
          event.preventDefault();
          inputs[nextIndex]?.focus({ preventScroll: true });
          return;
        }
      }
    }

    if (options.allowTextShortcut && options.onOpenText && (event.key === 'o' || event.key === 'O')) {
      event.preventDefault();
      options.onOpenText();
      return;
    }
  }
}

export function handleQuestionKeyDown(event: KeyboardEvent<HTMLElement>, options: QuestionKeyOptions) {
  handleNativeQuestionKeyDown(event.nativeEvent, options, true);
}
