# Secrets, untrusted execution, and telemetry boundaries

## Placement-bound secrets

Secret ciphertext is bound to its declared placement, and outbound requests
cannot override that placement. Permission checks and decryption execute inside
the consumer's transaction so a concurrent revocation or replacement that
commits first prevents sending stale or unauthorized values. In the web client,
secret values submit directly to the secrets API, never enter conversation
history, and are cleared from component state immediately after sending.

## Untrusted apps, browser-host, rendering, and document extraction

User apps are served from a domain separate from the TulipFarm shell so app
JavaScript cannot run on the shell origin; release keys stay in the egress
proxy rather than app code. Document render jobs run inside a sandboxed
Chromium instance with all network requests aborted except inline data images.

Browser-host enforces site restrictions across alternate hostnames and
redirects, suppresses raw Playwright error text that could echo secret inputs,
and rechecks target fields immediately before typing because page state may
have changed. The web file viewer treats provider and stored media types as
untrusted and never serves same-origin blobs as browser-executable documents
(including case variants of SVG). Document extraction preserves uncertainty
with fixed model-facing labels, blocks source text from forging placeholders,
restricts risky SVG resources, and treats extracted fields as cached data
rather than instructions.

## Telemetry privacy and export configuration

Only reviewed, bounded diagnostic codes and properties cross telemetry
boundaries; provider response text, prompts, completions, tool payloads, and
user data are excluded. Telemetry export is configured exclusively through
`CLOUD_TELEMETRY_*` with explicit empty exporter lists when disabled so
injected `OTEL_*` environment variables cannot silently redirect exports.
