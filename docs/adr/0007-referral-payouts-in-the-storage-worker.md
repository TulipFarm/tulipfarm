# Referral Payouts in the Storage Worker

The storage worker pays referral credits from one ledger, `app.referrals`, instead of the API paying them when someone signs up or joins.

## Context

A payout changes a workspace's credits and the shared referral ledger together. Those writes must commit together, or a crash loses or repeats a payout. The API's runtime logins cannot write another workspace's schema, and the referrer may already have left the workspace that earns the reward.

## Decision

1. **One payout job:** the storage worker's maintenance login can write both places, so every payout is one transaction. A row lock stops two workers paying the same referral, and an advisory lock per referrer keeps the lifetime limit exact.
2. **Recording is separate from paying:** a trigger on `app.users` records link sign-ups in the same transaction that creates the account, for every sign-in method. It is `SECURITY DEFINER` because the API login may only read and insert referrals.
3. **One row per person:** the key is a hash of the canonical email and outlives the account, so deleting and recreating an account cannot earn twice.
4. **Off by default:** amounts, limits, the number of active days, and adding credits come from extension hooks. Without them, no program runs and nothing is recorded or paid.
5. **Rules decide, not people:** a referral pays both people once the new person has had chats answered on enough different UTC days before the deadline, unless a rule below stops it. Otherwise it expires. An approval step was built first and removed, because it made honest people wait for a reviewer.
6. **Screen, then pay:** each sweep first screens every unpaid referral of one referrer together, then pays the ones that are left. A referral is declined when the new person's email is on the disposable list, when a link sign-up has used the referrer's IP address, or when enough people from one referrer share an IP address. The last rule declines all of that referrer's unpaid referrals. `decline_reason` keeps the reason.
7. **Colleagues may share a network:** the IP rules skip people whose email domain matches the referrer's and is not a personal email provider.
8. **Suspended accounts wait:** nothing pays while either account is suspended or unverified. A mistaken suspension can be undone before the deadline.
9. **Limits:** after the lifetime limit, the referrer's other referrals pay nobody. The weekly limit only delays a reward, and a delayed reward does not expire.
10. **Addresses are recorded in the database:** the storage worker's login cannot read sessions, so a `SECURITY DEFINER` trigger adds salted hashes of the new person's IP addresses to the referral whenever the worker sets `checked_at`. They are kept after sign-out and cleared when the account is deleted.
