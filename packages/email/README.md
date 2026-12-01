# `@tulipfarm/email`

React Email + Tailwind authoring package for TulipFarm's transactional emails.

Templates in `src/templates/` are compiled at build time into static HTML and plain-text templates
under `crates/tulipfarm-email/templates/`, which `crates/tulipfarm-email` embeds with
`include_str!` and renders in pure Rust with automatic HTML escaping.

## Local development

Start the React Email dev server (serves all templates in `src/templates/` on port `3005`):

```sh
pnpm dev:email
```

Open `http://localhost:3005` to inspect every template with live reload.

## Regenerating Rust templates

After editing any component, theme token, or template in `packages/email/src/`:

```sh
pnpm --filter @tulipfarm/email build
pnpm --filter @tulipfarm/email generate
```

`pnpm --filter @tulipfarm/email test` (and `pnpm --filter @tulipfarm/email check:templates`) fails
in CI if `crates/tulipfarm-email/templates/` drifts from the React Email sources.

## Rendering one template to stdout or a file

```sh
pnpm --filter @tulipfarm/email render -- --template invitation --html /tmp/invitation.html
```
