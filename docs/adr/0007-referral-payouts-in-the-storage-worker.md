# Referral Payouts in the Storage Worker

The storage worker pays referral credits from one ledger, `app.referrals`, instead of the API paying them when someone signs up or joins.

## Context

A payout changes a workspace's credits and the shared referral ledger together. Those writes must commit together, or a crash loses or repeats a payout. The API's runtime logins cannot write another workspace's schema, and the referrer may already have left the workspace that earns the reward.

## Decision

1. **One payout job:** the storage worker's maintenance login can write both places, so every payout is one transaction. A row lock stops two workers paying the same referral, and an advisory lock per referrer keeps the lifetime limit exact.
2. **Recording is separate from paying:** a trigger on `app.users` records link sign-ups in the same transaction that creates the account, for every sign-in method. It is `SECURITY DEFINER` because the API login may only read and insert referrals.
3. **One row per person:** the key is a hash of the canonical email and outlives the account, so deleting and recreating an account cannot earn twice.
4. **Off by default:** amounts, the limit, and adding credits come from extension hooks. Without them, no program runs and nothing is recorded or paid.
