# Design, Responsiveness & UX Reference

Detailed visual, interaction, copy, and accessibility standards for TulipFarm apps.

## 1. Visual direction and anti-template critique

Before writing code, complete a two-pass design check:

1. **Compact design plan:**
   - **Palette (4–6 named hex tokens):** base surface, secondary surface, primary ink, muted ink, primary accent, and optional semantic status tones — all chosen for the subject and meeting WCAG AA contrast (`>= 4.5:1` for body text, `>= 3:1` for large text and UI controls).
   - **Typography (1–2 distinct families):** deliberate font choice with a clear type scale, intentional weights, and comfortable body measure (`< 80ch`, ideally `60–75ch`; slightly looser line-height for serif body text).
   - **Layout & hero focal point:** open with the most characteristic element of the subject's world (an interactive tool, live data view, strong editorial headline, or visual showcase rather than an automatic stat strip). Left-align body copy by default; center only when purposeful.
   - **Restraint:** spend boldness in one memorable place and keep surrounding chrome quiet.
2. **Revise generic defaults before coding:**
   - Avoid uniform SaaS card grids (identical rounded cards, identical soft grey drop shadows, decorative gradient washes).
   - Avoid detached default palettes (warm cream + terracotta, or near-black + neon green) unless the brief asks for them.
   - Avoid template chrome: tracked ALL-CAPS eyebrow labels above every heading, single-word italic or colored accents inside headlines, decorative `01 / 02 / 03` numbering on non-sequential content, middle-dot meta strings (`A · B · C`), and `→` appended to every button or link.
   - Avoid scattered fade-and-slide-up animations on every section or hover lift on every card. Use motion sparingly — at most one purposeful entrance or state-change transition that clarifies what changed.

## 2. Real fonts and zero broken media

- **Load fonts properly:** whenever you specify a web font in CSS, load it in `index.html` (e.g. Google Fonts `<link>` with `display=swap` and `preconnect` hints) and provide a matching system fallback stack so text never flashes unstyled or silently falls back to an unintended face.
- **No guessed or hotlinked image URLs:** never invent external image URLs or hotlink third-party stock photos that can 404 or break. Use crisp inline SVGs, data visualizations, CSS geometry, or bundled/workspace assets.
- **Prevent layout shift (CLS):** give every image, illustration, and media container explicit `width`/`height` or `aspect-ratio` classes.

## 3. Mobile-first responsiveness

Design and verify across **mobile (`375px`)**, **tablet (`768px`)**, and **desktop (`1280px+`)**:

- **Zero horizontal overflow:** use fluid containers, `max-w-full` media, wrapping flex/grid tracks, and `overflow-x-clip` where needed so narrow screens never scroll sideways unintentionally.
- **Adaptive navigation:** collapse multi-item headers cleanly on narrow screens into a menu drawer or compact action bar rather than wrapping links into cramped rows.
- **Touch targets:** keep interactive controls (buttons, links, tabs, menu toggles) at least `44×44px` on touch viewports.
- **Adaptive data layouts:** transform dense multi-column tables or comparison matrices on mobile into stacked cards or horizontally scrollable containers with clear row labels.
- **Fluid spacing & type:** scale display headings, section padding, and gutters smoothly across breakpoints (`clamp()` or responsive Tailwind utilities) so mobile feels airy and desktop uses width purposefully without over-wide text lines.

## 4. Accessibility & TulipFarm UI rules

- **Semantic structure:** use `<header>`, `<nav>`, `<main>`, and `<footer>` landmarks, a single `<h1>` per page, and sequential heading levels.
- **Keyboard & motion:** preserve visible `focus-visible` focus rings on every interactive element, provide meaningful `alt` text on non-decorative images (and `aria-hidden="true"` on decorative icons), and honor `@media (prefers-reduced-motion: reduce)` / Tailwind `motion-reduce:`.
- **Component & icon rules:**
  - Use Vite + React 19 + TypeScript + Tailwind CSS 4 + `@tulipfarm/sprout` + `@tulipfarm/icons`.
  - Never use native HTML `<select>` elements; always use Sprout `Select`.
  - Never use emojis in UI; always use icons from `@tulipfarm/icons`.
- **Scale-ready pickers and lists:** design for hundreds of items — never render long unsearchable lists or checkbox matrices; provide search/filter controls and surface top or recent items first.
- **CSS hygiene:** avoid competing CSS selector specificities between custom stylesheets and Tailwind utilities that cancel out spacing or layout rules.

## 5. Working interactions and complete states

- **No dead controls:** every button, tab, filter, search input, form, and modal must perform its real action — never leave placeholder `onClick={() => {}}` handlers or `#` dead links.
- **Full state coverage:**
  - **Loading:** calm skeleton placeholders or inline loading indicators that match the loaded layout.
  - **Pending / submitting:** disable submit buttons and show clear progress labels (e.g. "Saving…") to prevent duplicate submissions.
  - **Validation:** clear inline field validation messages next to the affected input before and after submit.
  - **Empty:** explain what belongs here and offer a direct primary action.
  - **Error:** state plainly what failed and how to recover, without vague apologies.
  - **Fallback / 404:** handle unknown client-side paths cleanly with a link back to the main view.
- **Shareable URL state:** sync non-sensitive view state (active tab, search query, selected filters, calculator inputs when helpful) to URL query parameters so visitors can bookmark and share exact views.

## 6. Clear end-user UI copy

- Write from the visitor's perspective in plain language — never internal database or system jargon ("Notifications", not "Webhook config").
- Use active-voice, sentence-case CTAs that name the exact action ("Save changes", "Publish listing", not "Submit"), and keep the same verb consistent across buttons, confirmations, and toasts ("Publish" → "Published").
- Populate apps with realistic, domain-specific copy and examples rather than lorem ipsum.

## 7. Theme discipline and print/shareability

- **Commit to one cohesive theme:** choose either a light or dark theme that fits the subject matter and execute it completely rather than shipping a half-styled toggle. Add dual light/dark mode only when the brief asks for it, using full semantic tokens across both modes.
- **Print-ready views:** for reports, invoices, calculators, itineraries, or reference pages that visitors may print or save as PDF, include clean `@media print` / `print:` utilities (hiding nav chrome, preserving readable contrast, avoiding awkward page breaks inside cards or tables).
