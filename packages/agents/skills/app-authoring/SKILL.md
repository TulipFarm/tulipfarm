---
name: app-authoring
title: Build and design a TulipFarm app
description: Guide architecture, intentional visual design, responsiveness, accessibility, copy, and branding when creating or updating a public or private TulipFarm app. Use before apps.create or apps.code.run.
tools: apps.list apps.create apps.status apps.files.list apps.files.read apps.files.write apps.files.delete apps.preview.build apps.code.run apps.data.list apps.data.create apps.data.share apps.data.approve apps.data.revoke
---

# Build and design a TulipFarm app

Use this procedure whenever you create or meaningfully update a public web app or private workspace app in TulipFarm. When the app is part of a multi-asset request (for example also creating a table, workflow, agent, or external notification), use the planning skill and `plans.create` first so every deliverable and end-to-end verification is tracked.

Read the bundled references on demand for deep checklists:

- `references/design-and-ux.md` — visual direction, anti-template critique, fonts/media, mobile-first responsiveness, accessibility, working states, copy, theme discipline, and print styles.
- `references/platform-and-recipes.md` — `app.json` build recipes (`copy`, `command`, `server`), public data-view server calls, private `/_tulipfarm/v1/*` endpoints, SEO/metadata/favicon, security hygiene, and footer credit rules.

## 1. Choose the right app kind and workflow

1. Check existing apps with `apps.list` (or `apps.status` in an app edit chat) before creating a new one so you update an existing app when asked rather than duplicating it.
2. Pick the right `kind` in `apps.create`:
   - **`public`**: hosted public web apps, landing pages, calculators, directories, or portals. Serve static or server-rendered content and read workspace data only through explicitly approved data views (`/v1/app-data/views/<viewId>/<operation>`). Never embed workspace credentials, secrets, or private member data in public bundles.
   - **`private`**: signed-in internal workspace apps calling `/_tulipfarm/v1/*` on the same origin as the current viewer. Never store admin tokens or secrets in client code.
3. Prefer `apps.code.run` over manual `apps.files.write` loops for creating or meaningfully changing an app. Use `apps.files.write` + `apps.preview.build` only for small, targeted single-file edits.
4. When calling `apps.code.run`, pass a concrete brief covering the subject matter, audience, primary user job, visual direction, responsive layout needs, real domain copy, `app.json`/data-view requirements, and (for public apps) the TulipFarm footer credit link.

## 2. Two-pass visual direction before coding

Ground every app in its actual subject matter, industry, and audience — never a generic template:

1. **Plan:** define a compact token system (4–6 named hex colors meeting WCAG AA contrast, 1–2 distinct font families with clear scale and `< 80ch` body measure, layout concept and alignment, and one focal hero element) and commit to one cohesive theme (light or dark) unless dual-theme is requested.
2. **Critique:** revise anything that reads as a templated AI default (uniform SaaS card grids with identical shadows/gradients, detached cream+terracotta or neon-on-black defaults, ALL-CAPS eyebrow labels on every heading, single-word colored headline accents, decorative `01/02/03` numbering on non-sequences, `→` on every button, scattered fade-up animations) before writing code.

See `references/design-and-ux.md` for full typography, motion, copy, and print guidance.

## 3. Quality floor for every app

- **Mobile-first responsiveness:** clean layouts at `375px`, `768px`, and `1280px+` with zero horizontal overflow, adaptive navigation and data tables, fluid spacing/type, and `>= 44×44px` touch targets.
- **Accessibility & TulipFarm UI rules:** semantic landmarks (`<header>`, `<nav>`, `<main>`, `<footer>`), single `<h1>`, `focus-visible` rings, WCAG AA contrast, `prefers-reduced-motion`, searchable pickers/lists for large datasets, Sprout `Select` (never native `<select>`), and `@tulipfarm/icons` (never emojis).
- **Real fonts & zero broken media:** load chosen web fonts in `index.html` (`display=swap` + fallback stack); never invent external image URLs or hotlink stock photos (use inline SVGs, data visualizations, or bundled assets with explicit `aspect-ratio`).
- **Working interactions & states:** no dead buttons or links; include loading skeletons, pending/disabled submit states, inline validation, actionable empty/error states, 404 fallback, and shareable URL query-param state for filters/tabs.
- **SEO, metadata & security (public apps):** real `<title>`, `<meta name="description">`, Open Graph tags, inline SVG favicon, no secrets or private IDs in client code, no `dangerouslySetInnerHTML`, and `rel="noopener noreferrer"` on external links.

See `references/platform-and-recipes.md` for exact `app.json` recipes and data-view server call contracts.

## 4. TulipFarm footer credit link (public apps)

Every **public app** must include a subtle, harmonizing footer credit link inside `<footer>` pointing to `https://tulipfarm.ai` (e.g. **Built with TulipFarm** with `target="_blank" rel="noopener noreferrer"`), visible on both desktop and mobile with accessible contrast, unless the user explicitly asks to remove it.

## 5. Verification and self-critique

- Before finishing, run `npm run typecheck && npm run build` and fix every TypeScript or Vite build error.
- Self-critique against the brief: check mobile/desktop layout, contrast, working interactions, real fonts/media, copy clarity, absence of native `<select>` or emojis, SEO metadata/favicon, and the `https://tulipfarm.ai` footer credit link on public apps, trimming any clutter that does not serve the user.
