---
name: browser-setup
title: Browser-assisted setup
description: Guide a member through setting up a third-party service, token, webhook, or account setting in TulipFarm's live browser panel and collecting any generated secret safely through secrets.request without leaving TulipFarm.
tools: browser.act browser.handoff browser.signIn secrets.request secrets.list
---

# Browser-assisted setup

Use this procedure when a member needs to configure an external service, change a provider setting, create a webhook, or generate an API key or personal access token (for example, a GitHub classic PAT with `public_repo` scope for opening pull requests on third-party public repositories) and wants help doing it inside TulipFarm without navigating complex developer settings alone.

## Principles

- **Keep the member in control of sign-in, consent, and secrets.** Never ask the member to paste a password, 2FA code, API key, or token into plain chat text.
- **Never expose a generated secret to the model.** Once a page displays a newly created token, API key, or signing secret, do **not** call `browser.act` to snapshot or screenshot that page. Collect the value only through `secrets.request`, and navigate the browser away to a non-secret `https://` page (for example `https://github.com/settings/tokens`) once the member confirms.
- **Prefer pre-filled URLs.** When a provider supports query parameters to pre-select scopes or names, open that URL directly so the member only has to review and click confirm.
- **Scope secrets narrowly.** In `secrets.request`, list only the exact destination hosts needed by the integration or workflow, and always set `placement` based on the provider's authentication scheme (never leave it blank for the member to guess).

## Step-by-step flow

1. **Check existing secrets only when not replacing a failing token.** Call `secrets.list` (when available) to see whether a suitable secret reference already exists in this chat or run. If the member is fixing a failed workflow or run whose existing token was rejected (for example, a fine-grained GitHub PAT that cannot fork third-party repositories, or a token missing scopes), do **not** reuse that existing secret — proceed directly to Step 2 and open the provider's token creation page in the live browser panel.
2. **Never send manual instructions to open another tab.** Whenever the member needs a new token, API key, webhook, or provider setting, always call `browser.act` with `action: {"action":"navigate","url":"https://..."}` to open the provider's page in TulipFarm's live browser panel **before** calling `secrets.request`, so the member stays inside TulipFarm with the page right next to the chat.
   - For a GitHub classic personal access token for third-party public repository pull requests, call `browser.act` with:
     `{"action":{"action":"navigate","url":"https://github.com/settings/tokens/new?scopes=public_repo&description=TulipFarm"}}`
     (Always use a **classic** token `ghp_...` with `public_repo` scope — GitHub fine-grained tokens cannot fork third-party public repositories.)
3. **Hand off for sign-in and wait before requesting the secret.** If the site asks for sign-in, 2FA, passkey, or sudo confirmation, call `browser.handoff` with both `reason` and `signIn` set to the site's host (for example `{"reason":"Sign in to GitHub, review the pre-selected public_repo scope, and click Generate token","signIn":"github.com"}`), then **stop your turn and wait for the member to finish signing in**. Do **not** call `secrets.request` in the same turn as a sign-in `browser.handoff` — showing a secret input card before the member has signed in is confusing. TulipFarm automatically saves and preserves that authenticated browser session for future runs. Tell the member clearly what to do in the browser panel next to the chat and to reply once they are signed in or have generated the token.
4. **Collect any generated secret safely.** Only after the member is already signed in (no sign-in handoff needed, or after they reply that they signed in / generated the token):
   - Call `secrets.request` with a clear `purpose`, the right `kind` (`token` or `api-key`), the right `placement` (for example `{"kind":"bearer"}` for GitHub PATs and OAuth/bearer tokens, `{"kind":"header","name":"..."}` for custom-header API keys, or `{"kind":"browser"}` for website sign-ins), `requireNew: true` on any field that needs a newly generated or replacement secret (so the card opens ready for the new value instead of pre-selecting an existing saved secret), and exact `destinations` (for GitHub coding runs and PRs, include both `{"kind":"host","host":"github.com"}` and `{"kind":"host","host":"api.github.com"}`).
   - Tell the member to click **Copy** in the browser panel (which copies directly to their clipboard) and paste the token into the masked secret card. Secrets are saved to their personal secrets by default.
   - Do **not** snapshot or screenshot the page while the secret is visible.
5. **Clear the secret page, update and activate the workflow, confirm auto-recovery, and offer sharing.** After the member submits the secret card, navigate the browser away to a non-secret `https://` page (such as `https://github.com/settings/tokens`) before doing any further browser steps, wire the returned secret reference into the workflow step (for example `githubSecret` on a coding step) and activate the workflow with `workflows.draft(..., activate: true)` (which saves and activates immediately in Auto mode and automatically queues the latest failed run to recover from its last completed step). Tell the member explicitly that the workflow is updated and active, that the past failed run is automatically recovering from its last completed step (and older failed runs can also be retried from the workflow page), and ask whether they want to share the saved secret with their team or workspace (from Settings → Secrets).
