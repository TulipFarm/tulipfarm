import { useEffect, useState } from 'react';
import { z } from 'zod';
import { authClient } from '@/lib/auth';

const rememberedSchema = z.object({ credits: z.number().nullable() });

export function ReferralWelcome() {
  const [code] = useState(() => new URLSearchParams(window.location.search).get('ref'));
  const [credits, setCredits] = useState<number | null>(null);
  useEffect(() => {
    if (!code) return;
    let mounted = true;
    void authClient
      .$fetch('/referral/remember', { method: 'POST', body: { code } })
      .then(result => {
        const remembered = rememberedSchema.safeParse(result.data);
        if (mounted && remembered.success) setCredits(remembered.data.credits);
      })
      .catch(() => {});
    return () => {
      mounted = false;
    };
  }, [code]);
  if (credits === null) return null;
  return (
    <p role="status" className="text-sm font-medium">
      You were referred to TulipFarm. New accounts can get {credits.toLocaleString()} extra credits. They arrive after
      you have chatted on a few different days and we have reviewed the referral.
    </p>
  );
}
