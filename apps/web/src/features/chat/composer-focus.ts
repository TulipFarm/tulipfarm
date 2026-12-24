type SlashEvent = Pick<KeyboardEvent, 'key' | 'metaKey' | 'ctrlKey' | 'altKey' | 'defaultPrevented' | 'target'>;

function isEditable(target: EventTarget | null) {
  const element = target as Partial<HTMLElement> | null;
  if (!element || typeof element.tagName !== 'string') return false;
  const tag = element.tagName.toLowerCase();
  return tag === 'input' || tag === 'textarea' || tag === 'select' || element.isContentEditable === true;
}

export function shouldFocusComposerOnSlash(event: SlashEvent) {
  if (event.key !== '/' || event.defaultPrevented) return false;
  if (event.metaKey || event.ctrlKey || event.altKey) return false;
  return !isEditable(event.target);
}

export function handleComposerSlash(event: SlashEvent & Pick<KeyboardEvent, 'preventDefault'>, focus: () => void) {
  if (!shouldFocusComposerOnSlash(event)) return false;
  event.preventDefault();
  focus();
  return true;
}
