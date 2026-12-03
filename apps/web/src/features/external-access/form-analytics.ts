import { useEffect, useRef } from 'react';
import { analytics } from '@/lib/analytics';
import type { AccessTokenScope, Expiry } from './api';

export const tokenFormEvents = {
  opened: 'access_token_form_opened',
  fieldChanged: 'access_token_form_field_changed',
  submitted: 'access_token_form_submitted',
  failed: 'access_token_form_failed',
  created: 'access_token_created',
  copied: 'access_token_copied',
  abandoned: 'access_token_form_abandoned',
} as const;

export type TokenFormField = 'name' | 'scope' | 'expiry';
type Form = { name: string; scopes: ReadonlySet<AccessTokenScope>; expiry: Expiry };

const errorCode = /^[a-z][a-z0-9_.-]{0,63}$/;
const shape = (form: Form) => ({
  nameFilled: form.name.trim().length > 0,
  nameLength: form.name.trim().length,
  scopes: [...form.scopes].sort(),
  scopeCount: form.scopes.size,
  expiry: form.expiry,
});

export function useTokenFormAnalytics(read: () => Form) {
  const started = useRef(Date.now());
  const touched = useRef(new Set<TokenFormField>());
  const lastField = useRef<TokenFormField | null>(null);
  const ended = useRef(false);
  const readRef = useRef(read);
  readRef.current = read;

  const progress = () => ({
    ...shape(readRef.current()),
    fieldsTouched: [...touched.current].sort(),
    lastField: lastField.current,
    durationMs: Date.now() - started.current,
  });

  useEffect(() => {
    ended.current = false;
    started.current = Date.now();
    analytics.capture(tokenFormEvents.opened, shape(readRef.current()));
    const abandon = (how: 'navigated' | 'page-closed') => {
      if (ended.current) return;
      ended.current = true;
      analytics.capture(tokenFormEvents.abandoned, { ...progress(), how });
    };
    const pageHidden = () => abandon('page-closed');
    window.addEventListener('pagehide', pageHidden);
    return () => {
      window.removeEventListener('pagehide', pageHidden);
      abandon('navigated');
    };
  }, []);

  return {
    changed(field: TokenFormField, next: Partial<Form> = {}, detail: Record<string, unknown> = {}) {
      touched.current.add(field);
      lastField.current = field;
      analytics.capture(tokenFormEvents.fieldChanged, {
        field,
        ...detail,
        ...shape({ ...readRef.current(), ...next }),
      });
    },
    submitted() {
      analytics.capture(tokenFormEvents.submitted, progress());
    },
    failed(code: string | undefined) {
      analytics.capture(tokenFormEvents.failed, {
        ...progress(),
        ...(code && errorCode.test(code) ? { code } : {}),
      });
    },
    created() {
      ended.current = true;
      analytics.capture(tokenFormEvents.created, progress());
    },
    copied(result: 'copied' | 'failed') {
      analytics.capture(tokenFormEvents.copied, { result });
    },
    abandoned(how: 'cancel' | 'dismissed') {
      if (ended.current) return;
      ended.current = true;
      analytics.capture(tokenFormEvents.abandoned, { ...progress(), how });
    },
  };
}
