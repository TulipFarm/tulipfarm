# Referral Payouts in the Storage Worker

The storage worker pays referral credits from one ledger, `app.referrals`, instead of the API paying them when someone signs up or joins.

## Context

A payout changes a workspace's credits and the shared referral ledger together. Those writes must commit together, or a crash loses or repeats a payout. The API's runtime logins cannot write another workspace's schema, and the referrer may already have left the workspace that earns the reward.

## Decision

1. **One payout job:** the storage worker's maintenance login can write both places, so every payout is one transaction. A row lock stops two workers paying the same referral, and an advisory lock per referrer keeps the lifetime limit exact.
2. **Recording is separate from paying:** a trigger on `app.users` records link sign-ups in the same transaction that creates the account, for every sign-in method. It is `SECURITY DEFINER` because the API login may only read and insert referrals.
3. **One row per person:** the key is a hash of the canonical email and outlives the account, so deleting and recreating an account cannot earn twice.
4. **Off by default:** amounts, the limit, the number of active days, and adding credits come from extension hooks. Without them, no program runs and nothing is recorded or paid.
5. **A person approves every payout:** scripted accounts can sign up and send one message, so neither earns credits. A referral stays `pending` until the new person has had chats answered on enough different UTC days. It then moves to `review`, and the worker asks for a decision through the `request_referral_review` hook. Only `approved` referrals pay, for both people.
6. **The API records decisions but never pays:** `POST /v1/referral-reviews` hands the raw request to the `referralReviewer` slot, which checks the signature and the reviewer. The API login may update only the decision columns, and only a referral in `review` changes, so repeated clicks do nothing.
7. **Review requests can repeat:** a request is marked as sent after it succeeds. A crash between the two sends it again, which is harmless because a decision is recorded once.
8. **Shared addresses are compared in the database:** a `SECURITY DEFINER` trigger records whether both people have used the same IP address. The storage worker's login cannot read sessions.
