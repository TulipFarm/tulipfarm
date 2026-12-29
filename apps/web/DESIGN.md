---
name: TulipFarm web
description: A quiet control room for business operations.
colors:
  primary: 'light-dark(#188038, #75ce8e)'
  primary-foreground: 'light-dark(#ffffff, #0e2615)'
  primary-hover: 'light-dark(#146c2f, #8fd9a3)'
  primary-active: 'light-dark(#105825, #a6e2b6)'
  primary-text: 'light-dark(#146c2f, #75ce8e)'
  primary-subtle: 'light-dark(#edf7f0, #1b3323)'
  background: 'light-dark(#f9f9fa, #121213)'
  foreground: 'light-dark(#1b1b1b, #ffffff)'
  foreground-secondary: 'light-dark(#2f2f31, #e3e4e6)'
  faint-foreground: 'light-dark(#9c9d9f, #565759)'
  card: 'light-dark(#ffffff, #161617)'
  card-raised: 'light-dark(#ffffff, #1a1a1b)'
  popover: 'light-dark(#ffffff, #212123)'
  sidebar: 'light-dark(#efeff0, #09090a)'
  secondary: 'light-dark(#00000012, #ffffff14)'
  muted: 'light-dark(#0000000a, #ffffff0d)'
  muted-foreground: 'light-dark(#5c5c5e, #949597)'
  accent: 'light-dark(#0000000a, #ffffff0d)'
  border: 'light-dark(#dedede, #232426)'
  input: 'light-dark(#d2d2d2, #35373a)'
  field: 'light-dark(#89898e, #727277)'
  ring: 'light-dark(#188038, #75ce8e)'
  destructive: 'light-dark(#b42332, #ff929d)'
  destructive-subtle: 'light-dark(#fff0f1, #3b2228)'
  warning: 'light-dark(#8a4b08, #edc17c)'
  warning-subtle: 'light-dark(#fff4df, #352b1e)'
  info: 'light-dark(#245cba, #9cbdff)'
  info-subtle: 'light-dark(#edf3ff, #202e48)'
typography:
  display:
    fontFamily: '"Inter Variable", ui-sans-serif, system-ui, sans-serif'
    fontSize: '2.25rem'
    lineHeight: '2.75rem'
    fontWeight: 500
  headline:
    fontFamily: '"Inter Variable", ui-sans-serif, system-ui, sans-serif'
    fontSize: '1.5rem'
    lineHeight: '2rem'
    fontWeight: 500
  title:
    fontFamily: '"Inter Variable", ui-sans-serif, system-ui, sans-serif'
    fontSize: '1.25rem'
    lineHeight: '1.75rem'
    fontWeight: 500
  body:
    fontFamily: '"Inter Variable", ui-sans-serif, system-ui, sans-serif'
    fontSize: '0.9375rem'
    lineHeight: '1.5rem'
    fontWeight: 450
  label:
    fontFamily: '"Inter Variable", ui-sans-serif, system-ui, sans-serif'
    fontSize: '0.8125rem'
    lineHeight: '1.25rem'
    fontWeight: 500
rounded:
  sm: '0.25rem'
  md: '0.5rem'
  lg: '0.5rem'
  xl: '0.75rem'
  2xl: '0.75rem'
  4xl: '1.5rem'
spacing:
  unit: '0.25rem'
  compact: '0.5rem'
  sm: '0.75rem'
  md: '1rem'
  lg: '1.5rem'
  xl: '2rem'
  2xl: '3rem'
components:
  button-primary:
    backgroundColor: '{colors.primary}'
    textColor: '{colors.primary-foreground}'
    rounded: '{rounded.lg}'
    height: '1.75rem'
    padding: '0 0.625rem'
  button-primary-hover:
    backgroundColor: '{colors.primary-hover}'
  button-primary-active:
    backgroundColor: '{colors.primary-active}'
  button-outline:
    backgroundColor: '{colors.card}'
    textColor: '{colors.foreground}'
    rounded: '{rounded.lg}'
    height: '1.75rem'
    padding: '0 0.625rem'
  button-secondary:
    backgroundColor: '{colors.secondary}'
    textColor: '{colors.foreground}'
    rounded: '{rounded.lg}'
    height: '1.75rem'
    padding: '0 0.625rem'
  button-ghost:
    textColor: '{colors.muted-foreground}'
    rounded: '{rounded.lg}'
    height: '1.75rem'
    padding: '0 0.625rem'
  button-destructive:
    backgroundColor: '{colors.destructive-subtle}'
    textColor: '{colors.destructive}'
    rounded: '{rounded.lg}'
    height: '1.75rem'
    padding: '0 0.625rem'
  button-link:
    textColor: '{colors.primary-text}'
    rounded: '{rounded.lg}'
    height: '1.75rem'
    padding: '0 0.625rem'
  input:
    backgroundColor: '{colors.card}'
    textColor: '{colors.foreground}'
    rounded: '{rounded.lg}'
    height: '2rem'
    padding: '0.25rem 0.625rem'
  badge:
    backgroundColor: '{colors.primary-subtle}'
    textColor: '{colors.primary-text}'
    rounded: '{rounded.4xl}'
    height: '1.25rem'
    padding: '0.125rem 0.5rem'
  card:
    backgroundColor: '{colors.card}'
    textColor: '{colors.foreground}'
    rounded: '{rounded.xl}'
    padding: '1rem'
  navigation-active:
    backgroundColor: '{colors.accent}'
    textColor: '{colors.foreground}'
    rounded: '{rounded.md}'
    height: '1.75rem'
    padding: '0.5rem'
---

# Design System: TulipFarm web

This file is the single design source for the web app: Product, Personas, Brand,
and the Design System. Product, Personas, and Brand were confirmed by the owner
on 25 October 2026.

## Product

- **What it is:** One workspace where agents run business operations from the
  same records, knowledge, and tools as the team.
- **Why it's different:** People set the approval gates, so agents propose and
  a person approves the actions that matter. It replaces the copy and paste
  between a CRM, docs, the inbox, and spreadsheets, and it is open source
  (MIT) and self-hostable.
- **Surfaces:** workspace app: chat, Bud, Canvas, tables, files, agents, skills,
  workflows, connections, settings (Operate); auth and workspace signup
  (Persuade/Convert). The marketing site and docs live outside this repository.
- **Success looks like:** the Persona asks for work in chat or Slack, sees what
  the agents did and why, approves or rejects at the gates, and trusts the
  records left behind.
- **Constraints:** Pristine default standard (WCAG 2.2 AA; evergreen browsers;
  reduced motion respected; LCP < 2.5s on mobile; no new fonts or dependencies
  without approval). Exceptions: the app is a client-rendered single-page app
  behind sign-in, so it is not readable with JavaScript off. Colors, type,
  motion, and shadows must come from Sprout's `tulipfarm` theme. Must-keep
  assets: `public/logo-ink.svg`, `public/logo-white.svg` and favicons.

## Personas

### Ops lead: operations lead at a 5–50 person business (primary)

- **Context:** desktop browser, all day, every working day; switches between
  sales, support, and back-office work.
- **Job:** keep records accurate and work moving, and delegate repeatable work
  to agents and workflows.
- **Expertise:** domain expert; comfortable with spreadsheets and SaaS tools;
  not a developer.
- **Must feel in 5 seconds:** "I'm in control: I can see what the agents did and
  nothing important happens without my OK."
- **Deal-breakers:** an agent acting without a visible gate; ambiguous status
  (saved vs. active vs. completed); lost drafts; jargon such as MIME types,
  IDs, or raw payloads in the main view.
- **Delighted by:** dense but calm screens, keyboard speed, honest outcome
  labels, and recovery that keeps their work.

### Founder: owner on the go

- **Context:** phone or laptop between other tasks; short, frequent visits.
- **Job:** approve pending actions, ask quick questions, check that work got done.
- **Expertise:** knows the business deeply; little patience for setup.
- **Must feel in 5 seconds:** what needs a decision and how to give it.
- **Deal-breakers:** controls under 44px on touch; approvals hidden behind
  navigation; layouts that break at 390px.

### Builder: technical builder

- **Context:** desktop; self-hosts or configures the Cloud workspace.
- **Job:** define tables, agents, skills, workflows, and connections.
- **Expertise:** developer or ops engineer.
- **Must feel in 5 seconds:** the system's rules (permissions, revisions,
  approvals) are explicit and inspectable.
- **Delighted by:** exact state, revision badges, and details available in one
  collapsed **Details** disclosure rather than hidden.

### Teammate: occasional reviewer

- **Context:** works mostly in Slack; opens the web app from a link to review or
  approve.
- **Job:** understand one item and decide quickly.
- **Expertise:** knows their own area, not TulipFarm.
- **Must feel in 5 seconds:** what they were sent here to do.
- **Deal-breakers:** landing somewhere without the item in focus; terms they
  have never seen.

## Brand

- **Personality:** calm, precise, trustworthy.
- **Voice:** plain and short. Name outcomes exactly ("Saved in Files", "Plan
  complete"); never claim an outcome without evidence. Sentence case. Use the
  domain terms in the repository guide (table/row, saved/active/completed).
  Avoid hype, exclamation marks, and "AI magic" phrasing.
- **Admired references:** Linear, Attio. **Anti-reference:** Salesforce-style
  dense enterprise chrome.

## Overview

**Creative North Star: "Quiet control room"**

TulipFarm uses a compact, Linear-inspired interface for business operations.
Neutral navigation and clear text hierarchy keep records, conversations, and
actions easy to scan. Controls are compact and restrained. Green identifies
the main action within a region.

The owner confirmed this description and the name "Action green" on
29 September 2026, and the Linear-style depth hierarchy on 23 October 2026. This
snapshot was refreshed from code on 25 October 2026 and checked against Sprout 0.15.4 on 6 November 2026. Every color, the font, the type scale,
motion and shadows come from Sprout's `tulipfarm` theme
(`@tulipfarm/sprout/themes/tulipfarm.css`), which is the source of truth shared
with tulipfarm.ai. [`src/app.css`](src/app.css) only maps app token names
onto `--sprout-*` tokens, and `test/sprout-theme.test.ts` fails if it keeps its
own color values. Change colors in Sprout, not here. Component details come from
the sprout library (`@tulipfarm/sprout`) and app-local
[`src/components/`](src/components/), and shell composition from
[`src/pages/workspace.tsx`](src/pages/workspace.tsx). This is a source inspection,
not a new browser verification.

**Key Characteristics:**

- Compact controls with larger touch targets.
- Neutral navigation and green primary actions.
- Shared typography and semantic colors in both themes.
- Few backgrounds with small lightness steps; depth comes from hairlines, soft
  shadows, and translucent hover overlays.

## Colors

The public Packages gallery uses compact, equal-height linked Sprout cards:
a 20px colored outline Reicon with no background, title and small single-line
description with an ellipsis.
Icon strokes use Sprout's palette; categories, topic tags and versions are not shown on cards. The full
description remains available to assistive technology and on hover. Cards open
an in-app, version-specific detail page, never the public marketplace. Details
show the validated package's resources, inputs, capabilities, outputs and full
definition. A prominent package title and native metadata badges precede
resource groups with counts and the same type icons used in navigation.
The contents and install cards use native CardHeader/CardTitle components.
Resource-group Accordions use native trigger spacing,
without padded wrappers; page sections use 32px gaps and the columns use 24px.
One native Card contains closed resource-group Accordions. Opening a group
reveals its resources; opening a resource reveals its details and requested
state. No table opens by default. Native grid Tables show fields, type and rule badges, and
the package's actual starter records under their owning table. Skills retain
file CodeBlocks, agents show linked-skill badges and instructions, and workflows
use a native RecordList for ordered steps. Requested-state badges describe
intent, not live activation. Workspace inputs use type icons and badges in a
separate requirements card. Capabilities and outputs live in the closed
Technical details disclosure; capabilities use badges and outputs use type icons.
The full original definition remains available in a CodeBlock.
Install is a large native primary Button, stretched by its grid wrapper across
the top of a dedicated right-hand card beside the package summary. Approval
guidance and workspace inputs follow inside that card. On mobile the install
card follows the summary and precedes the resource list. Install opens New chat, sending
`Install <versioned package URL>` once. Resource installation still requires
review and approval in chat.
Public marketplaces can use
`/_chat?intent=install-package&packageName=marketing-content&packageVersion=1.0.0`
without knowing a workspace slug. This entry validates the package identity,
preserves the link through sign-in and profile completion, and uses the same
last-used accessible workspace (or first membership) as the app home page.
If no workspace exists, creation and provisioning retain the handoff. The
resolved private chat uses the same exact prompt, automatic send and A2UI
approval flow as the in-app Packages page. Other intents and malformed package
identities are rejected; arbitrary prompts and redirect targets are not accepted.
In the composer, marketplace URLs become inline `Package: <title>` pills with
the TulipFarm mark. Pasting, finishing a typed URL or leaving the input creates
the pill; code samples stay unchanged. Catalog titles fall back to the package
name when unavailable. Copy and send preserve the original URL, including its
version, query and fragment; the pill itself grants no approval.
Hover or keyboard focus offers **Open package in new tab**. Clicking the pill
opens the in-app, version-specific details page in a separate tab without
changing or sending the draft.
An exact `Install <versioned marketplace URL>` private-chat message opens one
saved A2UI reply containing the installer. The send transaction completes the
handoff without queuing model work, inspection tools, a skill annotation or
an extra explanation. Attachments, explicit skills and Planning mode retain
their normal reply behavior. Legacy package offers remain below the messages,
but a package already embedded in a saved reply is not repeated there.
The compact Sprout A2UI surface shows resource counts and expandable
contents, then asks one workspace input at a time. Selected answers remain
available during the mounted flow; the final review lets the person change an
answer without re-asking the others. Preflight runs after the last answer.
Only successful preflight enables the human-only Install package action.
The saved reply holds the exact marketplace URL, not an approval or a copy of
the definition. The client loads and validates that definition and builds the
domain surface with the package-install A2UI catalog. Domain adapters connect native Sprout
inputs and actions to permitted choices and the existing installer APIs.
The final Install package action records one protected approval bound to the
exact package and selected inputs. Installation then advances through every
resource without per-resource prompts, while still checking current access
and verifying the result. Running surfaces show progress, not competing approval
and continue buttons. Once every step and final verification complete, both chat
and canvas switch to a clear "<package> installed" success view. Progress and
technical records remain under a collapsed Installation details disclosure.
Retry appears only for a stopped
installation; manual refresh is inside Installation details. Legacy installs
without a whole-package approval require one explicit approval, never an
automatic backfill of consent.
The built-in Package install skill guides a short reply rather than a second
form; loading it does not approve a write. Package plans stay in the native
canvas, opened from the surface. Version, license and source metadata are
omitted from the chat surface; the exact version is retained in the package
definition and installation request.
In development, `?state=loading` and `?state=error` show the catalog's existing
feedback states without fetching the catalog. Retry clears the forced state.
Production ignores these parameters.
Loading uses six native Sprout skeleton cards in a three-column, two-row desktop
grid, matching the catalog's two-column and single-column responsive breakpoints.

### Primary

Action green supplies solid primary-button fills. In light mode the fill is
dark green with white text, and the hover and active tokens darken it. In dark
mode the fill is light green with dark text, and hover and active lighten it.
Green text uses `primary-text`, which becomes lighter in dark mode. The subtle green background supports badges and selected text.

### Neutral

The canvas and panel colors range from white and cool pale gray in light mode to
near-black and charcoal in dark mode. The sidebar recedes behind the content panel.
Titles and emphasized labels use `foreground`; default body text uses
`foreground-secondary`. Metadata and placeholders use `muted-foreground`.
`faint-foreground` is reserved for nonessential hints, not required information.
Decorative separators use `border`. Editable fields, outline buttons, and toggle
groups share the light `input` edge; idle inputs, textareas, and outline buttons
are flat rather than shadowed. These subtle idle edges maintain at least 1.5:1
contrast against the control surface in both themes, but do not promise 3:1 contrast.
Visible labels and strong focus, invalid, and checked states remain. The `field`
token still supplies high-contrast keyboard outlines for scroll regions.
This shared-control policy was approved and inspected on 12 October 2026.
The chat composer is a deliberate exception to the idle `input` edge: it uses
`muted-foreground/50` with a green focus edge, a flat `card` fill, and 12px corners.
The optional setup divider uses the quieter `muted-foreground/30` edge.

Destructive, warning, and information colors carry feedback. Success shares the
green text and subtle-background values. Feedback includes text or an icon as well
as color. File-type and provider colors remain specialized tokens in the stylesheet.

### Charts

Charts use `--chart-1` to `--chart-5` in order: green `#188038`/`#75ce8e`,
blue `#245cba`/`#9cbdff`, amber `#8a4b08`/`#edc17c`, violet `#7c4eb0`/`#c6a4ed`,
red `#b42332`/`#ff929d` (light/dark). Series also differ by label or shape.

### Dark mode

`src/lib/theme.ts` stores **System**, **Light**, or **Dark** under
`tulipfarm.theme` and sets a `light` or `dark` class on the root. Without a
class, `prefers-color-scheme` decides. Tokens use `light-dark()`, so review
every change in both themes.

## Typography

Self-hosted Inter Variable supplies headings and body text. The frontmatter records
the existing role sizes, not a geometric type scale. Display text belongs to the local
reference-page title; page headings use the headline role. Standard body copy uses
the body role, while controls and lists use the compact label size.

Chat messages, replies and the composer use Geist Variable, with Geist Mono for code,
to match the blog. Both are defaults that Appearance settings can change.

Captions and identifiers use 12px text with 16px line height. Introductory text uses
18px with 28px line height. Body text uses weight 450; controls and headings use 500.
Monospace is reserved for code, identifiers, and keyboard shortcuts. Numeric columns
use tabular numbers. Labels use sentence case.

## Layout

Spacing follows a 4px grid, with half steps for icon alignment. Standard controls
include 28px default and small buttons, 32px inputs and icon buttons, and 36px large
buttons. Tiny 24px controls belong in dense desktop toolbars. Primary controls,
select and combobox options, and menu items expand to at least 44px on coarse
pointers, where input text also becomes 16px. A `ChoiceGroup` option row is one
click target for its checkbox or radio.

The workspace shell has a 244px sidebar and one inset content panel. At desktop
widths, the panel has 8px top, right, and bottom margins, 12px corners, and a 1px
border. Both headers are 44px tall. The sidebar can collapse to a 48px icon rail.
Below 768px, content fills the screen and the sidebar opens as a 288px-wide sheet.
Use the shared sidebar's responsive behavior.

The inset panel is the only `main` landmark; pages scroll inside a plain container.
`PageContent` (`@tulipfarm/sprout/page-content`) fills the panel width with no
cap. Padding is 16px, growing to 24px horizontal and 20px vertical at 640px, with
16px between regions. Inside the shell, `PageHeader` (`@tulipfarm/sprout/page-header`)
places a 13px truncated title, any back link or breadcrumb, and the actions in the
44px top bar; its optional 13px muted description stays in the content. Outside
the shell it renders a 24px heading in place.

## Elevation & Depth

Ordinary panels stay flat. Spacing and thin borders separate content. Subtle shadows
lift controls, stronger shadows distinguish popovers, and the largest shadows
belong to dialogs.

Solid backgrounds follow one short ladder, lighter meaning closer to the user:
`sidebar`, `background`, `card`, `card-raised`, then `popover`. In dark mode each
step is 0.02 to 0.03 OKLCH lightness; in light mode `card`, `card-raised` and
`popover` are white and separate by border and shadow. `muted`, `accent` and
`secondary` are translucent overlays (white in dark mode, black in light mode), so
hover and selection read the same on every background. Anything that must hide
content scrolling beneath it, such as sticky headers, pinned columns and floating
controls, layers the overlay on an opaque base:
`linear-gradient(var(--muted) 0 0) var(--card)`. Mixing an overlay into a base
with `color-mix` stays translucent. Shadows come from Sprout's
`--sprout-shadow-control` and `--sprout-shadow-overlay`, mapped in `src/app.css`
to `--elevation-control`, `--elevation-popover`, and `--elevation-dialog`.

Transitions default to 150ms with `ease`; dialogs also use 150ms. Sidebar movement
uses 200ms linear transitions. The global reduced-motion rule reduces animation
and transition duration to 0.01ms and removes smooth scrolling.

## Shapes

Controls and navigation rows have 8px corners. Cards, popovers, attachment chips,
and dialogs have 12px corners. Small internal elements use 4px corners. Badges,
avatars, and glass chips can be pill-shaped. Glass banners use 20px corners.

## Components

Icons come from `@tulipfarm/icons`, which wraps Hugeicons (Stroke Rounded).
Import a named icon such as `AddIcon` and size it with a token: `xs` 12px,
`sm` 14px, `md` 16px, `lg` 18px, `xl` 20px or `2xl` 24px. Sidebar navigation
uses `lg`, controls `md` and dense rows `sm`. Each icon has its own module in
`packages/icons/src/icons/`, so a page loads only the icons it uses. To change
an icon everywhere, edit its module, such as `icons/chat.tsx`. Sizes and stroke
width live in `icons/create-icon.tsx`. Third-party marks use
`BrandIcon`. Prefer leading `@tulipfarm/icons` icons (`size="sm"`,
`aria-hidden="true"`) on `DropdownMenuItem` actions unless an edge case makes
icons unhelpful (such as dynamic or user-authored lists). Reuse the same icon
for the same action across the app:

| Action                     | Icon               |
| -------------------------- | ------------------ |
| Add / Create               | `AddIcon`          |
| Share / Access             | `ShareIcon`        |
| View details / Info        | `InfoIcon`         |
| Edit / Rename              | `EditIcon`         |
| Copy / Duplicate           | `CopyIcon`         |
| Refresh / Update / Replace | `RefreshIcon`      |
| Settings / Configure       | `SettingsIcon`     |
| Download / Export          | `DownloadIcon`     |
| Open external              | `ExternalLinkIcon` |
| Archive                    | `ArchiveIcon`      |
| Pin                        | `PinIcon`          |
| Unpin                      | `PinOffIcon`       |
| Hide                       | `EyeOffIcon`       |
| Show                       | `EyeIcon`          |
| Log out / Sign out         | `LogoutIcon`       |
| Delete / Remove            | `DeleteIcon`       |

Dropdowns are Sprout's searchable `Combobox` (`@tulipfarm/sprout/combobox`):
`ComboboxInput`, `ComboboxContent`, `ComboboxEmpty` and a `ComboboxList` of
`ComboboxItem`s, with `itemToStringLabel` for the field text. Never use a native
`<select>`. Keep a Sprout `Select` only for a short, fixed list that can't grow.

### People, teams, and large collections

Assume every workspace can have hundreds of users and hundreds of teams (as well
as large collections of projects, files, channels, or repositories). Design all
pickers, lists, and sharing UIs for that scale by default:

- **No long lists:** Never render every workspace user or team in a flat
  checkbox matrix, an unbounded vertical checklist, or a plain `Select`. In
  sharing and access views, list only the people and teams that currently have
  access, and make that list filterable (`SearchField`) once it grows past a
  handful of rows.
- **Always searchable:** Adding people, teams, or any other growing collection
  uses a searchable `Combobox` (or search-first picker with bounded/paginated
  results) rather than scrolling through an unranked list.
- **Recommendations on top:** Surface the most likely picks first before the
  rest of the directory — based on last used / recently shared with, the
  viewer's own teams, or relevant workspace context — clearly separated from
  general search results.
- **Google Docs sharing model:** By default, assets share the same three-level
  mental model (with explicit exceptions when an asset cannot be shared
  workspace-wide):
  1. **Only me** (restricted to the owner until shared).
  2. **Certain people and teams** with per-recipient access control, added via
     the searchable picker on top and managed in a **People and teams with
     access** list.
  3. **Everyone in the workspace** with an access-level control, surfaced in a
     **General access** section at the bottom (like Google Docs' Restricted vs.
     Everyone toggle).

### Business record tables

Shared Sprout tables always use a grid look: a visible `input`-color frame and
cell separators, a muted sticky header, and contained scrolling capped at 60dvh.
There is no shared `Table` variant prop. The app-local records grid retains its
own `grid` variant with the same visual treatment.
Sortable headers always show a direction control; active sorts have a filled
background. Low priority uses information blue, Medium/Normal uses warning
amber, and High/Urgent uses destructive red. Keep authored option labels intact;
normalize separators and case only when choosing a badge tone.

Checkboxes select the current page, with a mixed header state for partial
selection. Clear selection when the query, page, size, layout, revision, or loaded
row tokens change. Selected rows can be exported; deletion also requires current
delete access and confirmation. Delete sequentially, stop on a failed or uncertain
row, and use the existing receipt check and exact-request retry to recover.

The footer offers first, previous, and next pages plus sizes 10, 25, 50, and 100.
Use server cursors, reset them when the page size changes, and never infer an
absolute range from a linked cursor with an unknown offset. Leave space below
the footer so the floating assistant does not cover the controls.

Buttons use the shared `Button` variants. The default is a solid green action with
a white label and a control shadow. Outline buttons use a card fill and input border.
Secondary and ghost actions remain neutral. Destructive buttons use tinted red
with red text; link buttons use `primary-text` and underline on hover. Buttons and
inputs use a 2px focus outline with a 2px offset, overriding the global 1px outline
and 1px offset. Keyboard-scrollable regions get a 1px inset `field` outline on
keyboard focus only. Disabled controls are muted. Icon-only actions have accessible names.

Inputs have visible labels, a card fill, a thin `input` border, and no idle shadow.
Focus changes the border and adds an outline. Invalid fields use destructive
feedback, with error text linked through `aria-describedby`.

Cards have flat fills, a subtle ring, and 16px internal spacing. The small size uses
12px spacing. Inside sheets, sibling settings groups can use `Card surface="raised"`.
Its `card-raised` fill and edge separate it from the sheet: in dark mode the fill is
one small step lighter than `card`, and in light mode it stays white and lifts with
control elevation.
Do not nest raised cards. Keep account identity, status, and its outlined management
button together; repository configuration belongs in a separate panel.
Default badges have a tinted green fill and green text. Feedback
variants use the corresponding semantic colors.

Integrations is a directory, not a sheet. The list page has two tabs, Your apps
and Browse, each with a count, beside a `SearchField`; both stay sticky while
the list scrolls. The open tab lives in the `view` search param (`yours` or
`browse`) and switching it replaces the history entry; with no param, Your apps
opens when anything is connected. With nothing connected there are no tabs: the
page is Browse with its search. Your apps shows bordered cards, apps needing
attention first. Browse shows the apps this member can connect, then "Not
available to connect" for apps nobody here can connect, each with its reason in
a tooltip. That section stays collapsed behind a Show/Hide `Collapsible` unless
the member is searching or can connect nothing. Fewer than three connectable
apps use an auto-fit grid so they fill the row without leaving a hole. Row
descriptions wrap to two lines instead of truncating. Every row has a logo, a name that links to the app's page, a
subtitle and one outlined action (Manage, Connect, Set up); urgent actions
(Reconnect, Finish setup, Review tools) use `secondary`. A connected row's
subtitle starts with a `Status` mark and the word "Connected" or "Needs
attention", so state never rests on colour alone. Searching filters both tabs.

Adding an app that isn't listed opens one setup dialog (`SetupDialog`, Sprout
`Dialog` size `form`, placement `top`), from the header's "Add custom app"
action, chat connect cards, and reconnect. It opens from the top and reserves
its scrollbar, so fields that appear as you choose never move anything above
them; options never add helper text when chosen. The link field comes first
and fills the name; "Who can use it" and "How it signs in" are stacked radio
`ChoiceGroup`s, and rarer settings sit under Advanced. The primary action lives
in the footer and submits through the native `form` attribute; results such as
"Taking you to sign in" appear inside the same dialog.

Each app opens its own page at `/$workspaceSlug/integrations/<id>`, with a
breadcrumb, a hero (`BrandIcon` xl, name, status badge, maker and category, blurb,
one primary action), and line `Tabs` stored in the `tab` search param: Overview,
Accounts, Knowledge, Settings (admins), and Advanced. Overview pairs what the app
can do and example prompts with an "At a glance" aside. Knowledge progress uses
`KnowledgeMeter`: a stacked bar of searchable, queued, failed, skipped, and
over-limit items whose legend always lists all five states. A repository picker
keeps one vertical scrolling body with its selected count and actions in a
footer, associated with the owning form through the native `form` attribute.

Slack adds a Channels tab after Knowledge. It has no heading or intro and
lifts the page's `max-w-5xl` cap so the table fills the width. It lists every
channel the bot can see in a Sprout `Table` (`narrow="stack"`) with Channel, Agent, Replies to, and
Reactions columns, a `SearchField`, and an outline `ToggleGroup` (All, Every
message, Reactions) with counts, both at the default control height, and a muted
"Select a channel to edit…" hint for managers. Defaults are muted text, overrides are plain
text or an `info` badge, and a channel the bot has left shows a `warning`
badge. Managers open a row into a `Sheet` editor (agent `Combobox`, replies
`ChoiceGroup`, up to five bordered reaction rules, each a searchable emoji `Combobox`
(any standard or custom Slack emoji, glyph or custom image shown before `:name:`) above a required prompt `Textarea` the agent follows on the reacted
message; the table truncates each prompt to one line with the full text as a title);
others get a read-only note. Manager rows end in a ghost chevron button, hidden
in stacked cards. Closing a changed editor asks "Leave these edits?" like the
record editor. Saves send the row's version, confirm in a `role="status"` line at
the end of the toolbar (so the table doesn't shift), and a conflict offers to load the newer settings.

Workflows follow the same directory pattern. The list has a `SearchField`, an
outline `ToggleGroup` (Current, Archived) with counts, and one bordered list. Each
row is a link with a trigger tile (`TriggerIcon`), name, plain-language trigger
line, and a fixed-width status column (Sprout `Status` mark, label, next run).
Refresh and New workflow sit in the page header, and both the list and detail
pages use the full content width. An open workflow lives at
`/workflows/<id>` (legacy `?workflow=<id>` links redirect) and shows a
breadcrumb, a hero (trigger tile, name, a status line, and one muted line for
live revision, next run, and saved revision), an optional sponsorship notice,
and line `Tabs`: Overview (the diagram only), Runs (history first; the run form
opens only from **Start a run**), and Settings (access, scheduled runs, webhook
setup, and archiving). Keep each group to a few elements, show people by name
or "You", never raw IDs, and don't repeat a fact the summary already shows.

For dialogs whose controls arrive asynchronously, set `initialFocus` to a stable
title ref with `tabIndex={-1}`. Do not let loading order focus an unrelated
disclosure, and do not suppress keyboard focus rings on controls. Preserve Tab,
Escape, and focus return to the opening control.

Navigation uses compact 28px rows with 13px medium labels, 16px icons, and 8px gaps.
The active row uses the stronger translucent active fill and 8px corners. Inactive
rows use muted text; hover strengthens the text and adds the lighter translucent
hover fill. Mobile rows
are at least 44px tall. The collapsed rail shows tooltips for navigation labels.

`SearchField` (`@tulipfarm/sprout/search-field`) is a 384px-max list filter with
a leading search icon, accessible name, and a clear button when it has a value.
`SettingsGroup` and `SettingsRow` (`@tulipfarm/sprout/settings-list`) arrange
settings in bordered lists with 13px labels and 12px descriptions. Controls sit
to the right from 640px; rows stack below that width.

`FileAttachment` (`@tulipfarm/sprout/attachment`) has a compact chip variant
with a file visual, truncated label, and optional remove action. Only the composer
attachment row uses the carousel. Other chip rows wrap.

`GlassBanner` and `GlassChip` (`@tulipfarm/sprout/glass-banner`) supply an
illustrative header pattern. Sky-blue or dark-navy artwork
holds frosted pills with brand icons. Chips stack in narrow containers and scatter
across the art from 44rem. The float and pointer drag are decorative. Their colors
stay in the scoped `--glass-*` stylesheet tokens, separate from the action palette.
Third-party marks use `BrandIcon` (`@tulipfarm/sprout/brand-icon`).

Table layouts sit under a `ViewSwitcher` (`@tulipfarm/sprout/view-switcher`)
tab bar labelled **Layout**, whose tabs control the layout panel. Board uses
`Board` (`@tulipfarm/sprout/board`), with one read-only column per option of a
single-choice field plus a "No …" column. Each column loads its first 20 rows on
its own, with its own retry and a **Show all N in table** link. List uses
`RecordList` (`@tulipfarm/sprout/record-list`). In both layouts, clicking a row
opens the row editor when the user can edit. The Soul repository browser is a
`FileExplorer` (`@tulipfarm/sprout/file-explorer`), with a tree, live search over
names and text, and a read-only viewer. It stacks on narrow screens.

`ChatSplit` and `CanvasPanel` (`@tulipfarm/sprout/canvas`) give a chat a second
column, the Canvas, for tables, charts, to-dos, files, code, and pages. From 768px
the Canvas is a resizable panel (55/45 default, chat at least 40%, Canvas at least
320px) whose width is remembered. Below 768px an explicitly opened result fills
the screen, with **Back to chat**. Its 44px header holds one closeable tab per
user-opened result. Esc or the close control hides it; closing the last tab closes
the view. `CanvasToggle` appears only when opened items remain, labels its action
**Show canvas** or **Hide canvas**, and shows the open item count.

### New-chat home

Inspected 13 October 2026 in
[`private-conversations.tsx`](src/features/chat/private-conversations.tsx),
[`starting-tasks.tsx`](src/features/chat/starting-tasks.tsx), and
[`bud-provider.tsx`](src/features/chat/bud-provider.tsx). Local browser evidence
uses fictional dev-only data; it does not establish live provider or model behavior.

The home has three bands: a left-aligned greeting at the top, prompt cards and
widgets in the middle, and the composer pinned to the bottom like an open chat.
The greeting is dynamic (`pickHomeGreeting` in `greeting.ts`): each visit picks a
title at random from templates that fit the local time of day, with extra ones
for early mornings, Monday mornings, Fridays and weekends, and uses "Welcome"
only on a first session. Templates hold `{name}` for the first name and have a
plain form when there is no usable name. The whole title is one colour, with no
accented name, glow or emoji. The muted subtitle, drawn from its own time-of-day
pool, types itself in. The draw happens once per visit, so it doesn't change on
re-render.
The privacy fact belongs in the **Personal chat** control's tooltip, not the intro.
Only the middle band scrolls, and it starts at the top: the start screen never
auto-follows to the bottom as a conversation does. Add future home widgets, such
as **Upcoming meetings**, as cards in the middle band.

Separate **Start with a task** from **Set up your workspace (optional)**; the
heading carries the optional state, so add no separate footnote. When the saved
list has fewer than three prompts, top it up to three with general
planning/drafting prompts, skipping any whose id or label is already shown; this
implies no connected-data access. Preserve the saved-list loading, recovery, and
privacy contract. Recovery reloads saved state, never starts generation.

Show prompt cards as an even grid (`components/chat-suggestions.tsx`): three
equal cards in a row on desktop, the setup card spanning the full row below, and
one column on phones (compact horizontal rows on `< sm`). Each card has a tinted
icon tile, its kind (**Suggested for you**, **Suggested task**, **Set up your
workspace**, or — on the operations home — the operation/activity label) as a
small sentence-case label, provider marks or status badges on the right, and the
prompt as the title. Hover only tints the card; there is no spotlight, lift,
arrow or entrance stagger. The whole card is the hit target, with keyboard focus.
Choose icons from the action's meaning; source-picker actions show the actual
provider. Disable the cards while the composer holds text or staged content.
Honour reduced motion for every animation.

When a workspace has active operations or recent runs (`operations-home.tsx`),
the home switches to the operations view: the same dynamic `pickHomeGreeting`
title paired with a 24-hour operations pulse line, up to three live prompt cards
derived from blocked runs, pending decisions, in-flight runs, and overnight
activity, and a compact vertical **Operations** list (up to five rows with a
**View all** link to Workflows). On mobile (`< 768px`), the chat composer moves
the scope selector and model picker into a borderless row beneath the input and
keeps action buttons visually compact (`24px`) with an expanded touch hit area.

The home and an open chat share one footer: same padding, one-row input,
fixed-height toolbar and the "TulipFarm can make mistakes" line, so the composer
sits at the bottom edge and never moves when a chat starts. The **Bud quick
chat** launcher docks in the header on the home, as it does in open chats and
the calendar, so it never reserves space under the composer.

Sending from the home uses a view transition: the composer keeps its place, the
home content fades and blurs out, and a clicked card morphs into the sent message
bubble (a typed message slides up instead). Name only the visible, non-compact
chat's elements so transition names stay unique while Bud's popup is mounted.
Skip the transition when reduced motion is on or the browser lacks it.
The new-chat placeholder updates independently of Bud's compact reply field.

The main composer shows **Personal chat** or its selected project; this is a real
sharing boundary. **Bud quick chat** is a separate persistent private conversation,
made explicit by its **Separate private chat** caption. Do not merge the entry
points or imply that the main chat is public. Keep Bud's draft when its popup
closes or moves to the full chat. Label Files and Skills on desktop; retain
accessible names when those controls collapse to icons on phones.

Keep the sidebar header compose control as a direct **New chat** link, with top
navigation showing **Search**, **Tasks** (plus its quick-add **New task**
action), and a **More** menu grouping **Data** (Files, Data tables, Knowledge,
Integrations) and **Automate** (Agents, Workflows, Apps) with **Chats** below,
followed by the workspace Agents panel. The panel opens on **All agents**: each
agent with its last chat, pinned agents first and hidden ones in a collapsed
**Hidden** section. **Recent chats** lists chats with the agent's name. A turning
green ring (`agent-working-ring`) circles an avatar while that agent is working,
here and beside **Thinking** in a chat; it stays still with reduced motion. Pins and
hidden agents belong to each member's account. Keep authorization
notices on neutral surfaces with warning-colored status text. Explain the impact
and keep the repair action beside it on desktop, wrapping on phones.

Review both themes, setup closed/open, and narrow screens using the real local
route. Visual ratings guide refinement; they are not accessibility certification
or proof that a live user journey succeeds. See the
new-chat verification entry for repeatable checks
and mock scenarios for local previews.

### Chats list

The chat category is **Personal chats**, with **Personal chat** for singular
labels. Use the same names in scope pickers, file pickers, errors, help text, and
accessible labels. Keep privacy explanations such as **Only you can see these
chats** and Bud's **Separate private chat** caption; the rename does not change
ownership, sharing, stored identifiers, or permission checks.

Show each title with its local activity date/time directly underneath, followed
by a separate action-menu column. Do not leave a spacer column or send dates to
the far side of a wide screen. Keep titles prominent, metadata muted, and each
row keyboard-accessible. Search, scope, and Active/Archived form one toolbar;
the status filter is the same outline `ToggleGroup` at the default control height
that every list page uses for its status or view filter (Tables, Agents,
Workflows, Tasks, Skills, Knowledge). Preserve search recovery, rename
validation, archive/Undo, deletion confirmation, and project isolation.
Below 640px, Tasks uses a grouped list with labelled Assignee and Visibility
selects above search so both filters fit without horizontal scrolling.

The list has enough bottom space to scroll its final action clear of Bud.
Verify both themes and narrow widths through the
Chats list mock.
Inspected 13 October 2026 in
[`workspace-chats.tsx`](src/pages/workspace-chats.tsx) and
[`data-list.tsx`](src/components/data-list.tsx).

### Workspace signup

Ask for a workspace name, then an account if signed out. **Edit** returns to
the name. Signed-in users confirm with **Create workspace**. Open chat with
the visitor's original message as an editable draft, or offer optional
examples if there is no message. Never send automatically or require a tool
connection during signup.

Every auth page keeps the animated agent gradient in the aside. Moving between
steps focuses the page title, which is underlined only for keyboard focus.

Login uses the same layout: Google first, then email and password with
**Forgot password?** on the password label row, **Log in** as the only primary
button and the email link as the secondary action.
Inspected 22 October 2026 in [`auth.tsx`](src/pages/auth.tsx) and
[`form.tsx`](src/features/auth/form.tsx).

### Workflow conversations

Inspected 13 October 2026: the real conversation and workflow viewer share the
seeded preview.

- Use aligned numbered answer rows, not filter chips. A recommendation is guidance,
  not a selected answer. Render it as a small blue info badge;
  use a checked control and green row treatment for the actual selection.
- Condense the idle composer while questions are pending. Restore tools on focus
  without remounting the editor. When the shown question accepts typed text, a
  typed reply is its answer and the placeholder says so. Otherwise the reply is a
  separate message. A reply never decides an approval.
  Remove routine request Details; keep recovery visible when needed.
- Use one soft question-panel edge and faint answer separators. Keep request
  health below the panel only when needed, separate from the answer-action footer.
  A paused status check must not look like a paused workflow.
- Group choices and the message composer with a 4px gap while a question is
  pending. They share an input area. The composer submits an answer only when
  the shown question accepts typed text; files and skills go as a separate
  message, with a note below the composer. Follow the decision-input principles.
- Keep Continue available for validation. Missing input shows an inline error
  and focuses the answer. External locks show their reason; uncertain writes
  retain the exact-response retry. Automatic status checks are not workflow runs.
- Keep the question separate from setup context. Render saved prompt text intact;
  do not infer or remove requirements by splitting prose.
- Collapse identical workflow references within a message by workflow and revision.
  Different revisions and different workflows remain separate results.
- A workflow Canvas has one title and one revision badge. Saved/active describes
  the definition, not readiness, a completed run, or a delivered message.
  Keep current-workflow navigation beside the display controls rather than in
  another header row.
- Fit short diagrams within the visible Canvas. Longer graphs keep readable
  cards, pan/zoom, and the Steps view. Hide integration handles in the read-only
  viewer, while keeping inspection and keyboard controls.
- Integration notices, action-list errors, and request status have separate
  recovery actions. Never infer a causal link just because they appear together.

### Canvas

Chat owns progress, outcome summaries, questions, and review entry points.
Canvas is an optional detailed view, not a second activity feed. If a Canvas view
reads like a chat message, redesign it.

- Group messages by sender: 4px between messages from the same sender, 12px when
  the sender changes and 24px before a time. A person's own message uses the
  agent's color with white text.
- Each message has one `…` menu, shown on hover or focus. It holds the date, Copy
  and, on replies, Good response and Bad response. Never show model names,
  timings or request IDs there.
- Keep work apart from messages. A muted bubble is always something the assistant
  is telling the person: a short opening message, an answer, or a problem. The
  opening message stays above the answer. Work is one quiet line without a
  bubble. Never show the model's reasoning.
- While a reply is running, that line names the current step in plain words, such
  as “Checking the Orders table”, and the next step replaces it. Before the first step it says “Thinking”; never fill
  the wait with made-up steps. Remove it when
  the answer starts or the reply stops or waits for someone. It leaves no record.
- Do not list calls, counts, step numbers, tool names, code, or fetched pages.
  Internal skill reads, plan updates, and the step that asks a question never
  appear.
- When the reply stops, failed, denied, and unconfirmed steps become a message
  with the cause and the next step. Drop one that a later call got past, and
  a failed workspace read once any later step works.
- Problems from work after an answered question appear below that question.
- Keep result summaries and review entry points in the chat. Render each review
  controller once. Keep the approval and question docks. Plans are a chat-scoped
  block, not assigned to a message without source evidence.
- Only an explicit action opens or selects a result. Passive updates must not
  open a view, add a tab/history entry, steal selection, focus, or scroll.
  Show offscreen updates through the existing jump-to-latest control.
- Planning is the bounded exception: a new plan may open once on desktop in the
  visible full chat when no result is selected. Initial history, returning lists,
  hidden/compact chats, and later progress must not reopen it or replace a chosen
  result. Phones retain chat and expose **Open plan**.
- A finished plan (completed, stopped, or failed) shrinks to one line in chat:
  its title, outcome, and **Open plan**, which opens the full plan. Draft,
  running, and paused plans keep their task list and controls.
- Keep composer text, attachments, skill selection, caret, and result inspection
  state through view changes. An open mobile result exposes a return-to-chat
  control when input/review is needed; it never redirects automatically.
  Mobile browser Back returns to chat before leaving it. Return focus to the
  opener when available.
- Keep only user-opened results mounted, including inactive tabs. Passive updates
  can refresh them but cannot recreate a closed tab. Chat cards reopen results.
  Bud keeps the same compact conversation; an explicit detailed result opens in
  full chat.
- Row results reread current permission-checked data. `rows.list` keeps its
  normalized query and cursor; `rows.page` and `rows.get` keep only the returned
  page's IDs or the requested single-row ID. They never display receipt snapshots.
  A missing row or changed table revision is unavailable, not a fabricated result.
  Label canonical navigation **Open current table**, separate from the exact
  query or returned IDs. Calendar reads are saved snapshots; **Open live
  calendar** is a separate action. Historical workflow views stay pinned;
  **Open current workflow** does not promise that historical revision.

- Lead with one visual subject, such as an event card with a date tile, a table,
  or a chart. Give it the largest type and most space.
- Show changes when the source records them: strike through the old value and
  highlight the new one. Never invent a before/after snapshot from current rows.
  Mark added and removed people as colored chips.
- Use icons, badges, and chips for settings like notifications, Meet, recurrence,
  and the target account. Don't use label/value lists or full sentences.
- Show one status badge at the top. Use icon buttons for refresh.
- Put IDs, payloads, digests, and raw responses in one collapsed **Details**
  disclosure.
- Google file proposals use a compact chat result and a Canvas review. Show the
  proposed file through its real viewer; file types are labels such as
  **Google Slides**, not MIME strings. Keep the exact draft download available.
  Approval, execution, and a confirmed save are separate states. An unconfirmed
  response overrides a stale approval or expiry label until status is recovered.
  A completed plan says **Plan complete**; it is not evidence that Google saved
  a file. Workspace-created files say **Saved in Files**.
- The shared `ResultCard` uses real app logos on the left, a title and
  explicit outcome, and one Canvas action. Show at most two unique logos;
  additional apps use `+N`. Let each stack fit its own contents, with a 12px
  gap before the title rather than aligning unrelated cards. Logos and overflow
  counts use the shared `BrandTile` frame, also used by Integrations through
  `BrandIcon`: the same border, background, radius, padding, and shadow.
  All desktop tiles are 36px; interactive touch tiles remain 44px.
  Overlap only tile padding, never the brand marks. Each logo opens a
  per-app action panel on hover, click, tap, or keyboard activation; `+N` opens
  the hidden apps and their actions. Preserve pending, failed, and unconfirmed
  action states. Canvas uses the same recorded actions. Completion copy names
  the actual outcome instead of only saying "Complete".
  Files, completed plans, and completed workflow runs share this layout.
  App lists must come from structured evidence, not guesses from chat text.
  Google, Slack, GitHub, recorded connector activity, files, records, plans,
  and workflows use this shared layout. Plan apps require matched evidence
  call IDs; workflow apps come from typed steps. Missing evidence uses a
  native or generic icon, never a guessed brand. Pending and uncertain
  decisions survive closing and reopening Canvas.
- Keep visible copy to labels and short state phrases. Keep alerts for errors
  and uncertain outcomes, each one short sentence.
- Put approval at the bottom, after the item: a short checkbox and the buttons.
  Table proposals instead keep their decision controls above the chat composer;
  the schema Canvas shows the proposal's current status and directs people there.

[`calendar-action-canvas.tsx`](src/features/google/calendar-action-canvas.tsx)
is the reference. Full-page reviews outside the Canvas can stay more explicit.

Use UI states for feedback and recovery, and the
shared component policy for composition.

### Reply layouts

An assistant reply can carry a saved A2UI 1.0 layout, drawn by Sprout's
`A2uiSurface` with the `sprout/basic@2` and `tulipfarm/chat@2` catalogs. A
`chat` layout draws inline; a `canvas` layout shows its summary and a button
that opens it in Canvas, which opens by itself while it is the latest reply on
a wide screen. Invalid layouts fall back to the reply's text.

- Buttons send their `userMessage` as the person's next message, with the
  action and its values stored beside it. The sent message shows those words
  with the values listed underneath, and starts a reply like the composer.
- Each layout answers once. Its controls are read-only after an action from it
  was sent, while a reply is running, or when the chat can't send.
- `searchRows` and `listMembers` lookups fill form choices under the viewer's
  own access. They never start a reply or call a model.
- The agent's screen actions (`openInCanvas`, `focusComponent`) run only on the
  live reply, never when a saved reply is reopened.
- While a layout streams, a `chat` layout draws each component as it arrives,
  with Sprout's placeholders for the rest and every control read-only. A
  `canvas` layout shows only a status line naming the report until it is saved,
  so it never flashes in the chat first.

### Chat Canvas activity

Inspected 13 October 2026:
[`private-conversations.tsx`](src/features/chat/private-conversations.tsx),
[`canvas-items.tsx`](src/features/chat/canvas-items.tsx), and
[`row-view.ts`](../../packages/conversations/src/row-view.ts).

Presentation follows the [Canvas rules](#canvas). No activity opens Canvas,
including hidden skill discovery/read/status calls. Older-page loading retains
loaded activity with retry.
Real committed call-state events render immediately, independently of coalesced
history reads. Reconnect rereads authoritative history; terminal receipts win over
stale live updates. Expansion survives provisional-to-saved history catch-up.
Result-opening controls stay outside collapsed activity.
Cancelled activity uses a muted slashed stop icon. Failed replies keep explicit
retry/cancel controls in chat; questions and approvals retain their decision controls.
Use the Canvas mock for state
examples and browser checks.

| State                                | Presentation and recovery                                                                   |
| ------------------------------------ | ------------------------------------------------------------------------------------------- |
| No result                            | Normal chat; no empty Canvas or activity count in its toggle.                               |
| Running                              | Compact chat progress; optional full call list with source links.                           |
| Completed                            | Receipt-derived summary and explicit result action; no automatic opening or focus change.   |
| Opened result loading/empty          | Local skeleton or honest empty state; chat and its draft stay mounted.                      |
| Failed/denied/unconfirmed            | Distinct status, current access checks, and existing valid recovery.                        |
| Refresh failure                      | Retain valid content and inputs with retry; authorization loss still clears protected data. |
| New question/review while inspecting | Return-to-chat attention action; no forced close or tab switch.                             |
| Close/reopen/breakpoint change       | Preserve composer and opened result state; mobile uses Back, Escape, and browser history.   |

## Do's and Don'ts

- Do keep navigation neutral and reserve green fills for main actions.
- Do design all people, team, and sharing UIs for hundreds of users and hundreds
  of teams: search-first pickers, recommendations on top (last used, viewer's
  teams), and bounded, filterable lists of assigned items.
- Don't use dark-mode primary-button green as a body-text color.
- Don't nest elevated cards to separate ordinary content.
- Don't use a native `<select>`; use `@tulipfarm/sprout/combobox` for searchable/growing lists or `@tulipfarm/sprout/select` for short, fixed lists.
- Don't render all workspace users or teams as long unsearchable lists, checkbox
  matrices, or plain `Select` dropdowns.
