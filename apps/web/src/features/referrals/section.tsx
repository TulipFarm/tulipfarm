import { useState } from 'react';
import { Link } from '@tanstack/react-router';
import { CheckIcon, CopyIcon, HandshakeIcon, UserAddIcon } from '@tulipfarm/icons';
import { Button } from '@tulipfarm/sprout/button';
import { cardVariants } from '@tulipfarm/sprout/card';
import { Input } from '@tulipfarm/sprout/input';
import { Popover, PopoverContent, PopoverTrigger } from '@tulipfarm/sprout/popover';
import { referralResponseSchema } from '@tulipfarm/workspaces/contracts';
import { ModelRead } from '@/features/models/read';
import { settingsRequest } from '@/features/settings/api';
import { useFeatureRead } from '@/lib/query';

const credits = (value: number) => `${value.toLocaleString()} credits`;

export function ReferralSection({ workspaceId, workspaceSlug }: { workspaceId: string; workspaceSlug: string }) {
  const [copy, setCopy] = useState<'idle' | 'copied' | 'failed'>('idle');
  const read = useFeatureRead({
    key: ['referral'] as const,
    load: async signal =>
      referralResponseSchema.parse(
        await settingsRequest(`/workspaces/${encodeURIComponent(workspaceId)}/referral`, signal, 'POST', {}),
      ).referral,
  });
  async function copyLink(url: string) {
    try {
      await navigator.clipboard.writeText(url);
      setCopy('copied');
    } catch {
      setCopy('failed');
    }
  }
  return (
    <ModelRead state={read.state} refresh={read.refresh} label="referrals">
      {referral => {
        if (!referral) return null;
        const complete = referral.rewardsEarned >= referral.rewardLimit;
        return (
          <section
            aria-labelledby="referral-title"
            className={cardVariants({ size: 'sm', className: 'flex flex-row flex-wrap items-center gap-3 px-4' })}
          >
            <div className="flex min-w-0 flex-1 basis-72 items-center gap-3">
              <HandshakeIcon aria-hidden="true" className="shrink-0 text-primary-text" />
              <div className="min-w-0">
                <h2 id="referral-title" className="text-sm font-medium">
                  {complete
                    ? 'You have earned every referral reward'
                    : referral.newUserCredits === referral.linkReward
                      ? `Refer a friend and you both get ${credits(referral.linkReward)}`
                      : `Refer a friend: they get ${credits(referral.newUserCredits)}, you get ${referral.linkReward.toLocaleString()}`}
                </h2>
                <p className="text-xs text-muted-foreground tabular-nums">
                  {credits(referral.creditsEarned)} earned ·{' '}
                  {complete
                    ? `all ${referral.rewardLimit} rewards earned`
                    : `${referral.rewardsEarned} of ${referral.rewardLimit} rewards`}
                </p>
              </div>
            </div>
            <div className="max-sm:order-last">
              <Popover>
                <PopoverTrigger render={<Button variant="ghost" />}>How it works</PopoverTrigger>
                <PopoverContent align="end" aria-label="How referrals work">
                  <ul className="flex list-disc flex-col gap-2 pl-4 text-sm">
                    <li>A friend new to TulipFarm gets {credits(referral.newUserCredits)} in their first workspace.</li>
                    <li>This workspace gets {credits(referral.linkReward)} for each friend.</li>
                    <li>A new teammate you invite by email earns this workspace {credits(referral.teammateReward)}.</li>
                    <li>
                      Credits arrive on their own after the new person has chatted with their assistant on a few
                      different days in their first month.
                    </li>
                    <li>
                      You can earn {referral.rewardLimit} rewards across all workspaces. If many friends join at once,
                      some rewards arrive later. After your last reward, new friends do not get extra credits.
                    </li>
                    <li>
                      Temporary email addresses, suspended accounts, and accounts that share your network do not earn
                      credits. Teammates with the same company email address can share a network.
                    </li>
                    <li>Your link never gives access to this workspace.</li>
                  </ul>
                </PopoverContent>
              </Popover>
            </div>
            <Button
              variant="outline"
              nativeButton={false}
              render={<Link to="/$workspaceSlug/members" params={{ workspaceSlug }} />}
            >
              <UserAddIcon aria-hidden="true" />
              Invite teammates
            </Button>
            <Button onClick={() => void copyLink(referral.url)}>
              {copy === 'copied' ? <CheckIcon aria-hidden="true" /> : <CopyIcon aria-hidden="true" />}
              {copy === 'copied' ? 'Copied' : 'Copy link'}
            </Button>
            <p role="status" className={copy === 'failed' ? 'basis-full text-sm text-destructive' : 'sr-only'}>
              {copy === 'failed'
                ? 'Could not copy the link. Select it and copy it instead.'
                : copy === 'copied'
                  ? 'Link copied.'
                  : ''}
            </p>
            {copy === 'failed' && (
              <Input
                aria-label="Your referral link"
                readOnly
                value={referral.url}
                onFocus={event => event.currentTarget.select()}
              />
            )}
          </section>
        );
      }}
    </ModelRead>
  );
}
