---
name: wireup-ui
description: Design rules for every WireUp app surface (home, projects, examples, workspace, 3D bench, dialogs). Read before writing or restyling any UI in frontend/. Covers tokens, type, colour, layout, motion and the AI-slop patterns to avoid.
---

# WireUp UI

WireUp is an engineering instrument. Aim for a precision tool: a good oscilloscope, Linear, a Leica. A poster is the wrong target. The UI should recede so that the circuit, the code and the 3D world carry the colour and the motion.

All tokens live in `frontend/src/styles/tokens.css`. Use them. Never hard-code a hex value, a radius, a duration or an easing in a component.

## 1. Banned: the AI-slop tells

Remove these on sight:

- **Colour floods.** A saturated brand colour as the page background, or green on everything. The accent belongs on one primary action per view and on live state, nowhere else.
- **Decorative grids, blueprint lines, corner brackets, scanlines, "terminal" chrome.**
- **Purple, blue or cyan gradients.** Also glassmorphism, glows, neon outlines and 3D blobs.
- **Fake type treatments.** Widely tracked UPPERCASE MONO used as decoration (`THE START OF SOMETHING REAL`). Ultra-wide display faces such as Orbitron. Mono only for data.
- **Hard offset "neo-brutal" shadows** (`4px 4px 0 #000`) and 2px black outlines.
- **Fake affordances.** `↗` arrows on internal links. Four icon buttons on every card. Emoji as icons.
- **Centred hero plus three cards** as a default layout. Taglines that say nothing ("A little spark. A big possibility.").
- **Dot-separated word strings** (`Circuit · firmware · physics`, `Saved · r12`, `Early access · Windows · macOS`). Write a sentence or a comma list instead (`Early access for Windows, macOS and Linux`, `Saved, revision 12`). No `●`/`○` glyph dots as status either.
- **Animation for its own sake.** Looping shimmer, typewriter or handwriting effects, bouncing icons, parallax.

## 2. Type

- UI font: **Geist** (`--font-ui`). Data font: **Geist Mono** (`--font-mono`), only for values, pins, code, versions, times and IDs.
- Scale: 12 / 13 / 14 (body) / 16 / 20 / 28 / 44. Use letter-spacing `-0.01em` from 20 px up and `-0.025em` at 44 px. Never track lowercase text positively.
- Sentence case for every label, tab, button and heading. Uppercase only for 11 px overlines, at weight 500 with +0.04em tracking, and at most one per view.
- Weights: 400 body, 500 labels and controls, 600 headings. Never 800 or 900.
- Use `font-variant-numeric: tabular-nums` on every changing number (voltages, angles, times).

## 3. Colour

- Neutral graphite surfaces in dark and warm off-white in light. Both are defined as `light-dark()` pairs.
- One accent: WireUp green (`--accent`). It is a little deeper than the old #00a86b, so white text on it passes contrast.
- Status colours (`--ok`, `--warn`, `--bad`) are for state only, never for decoration.
- Separate layers with luminance steps (`--bg`, `--surface`, `--raised`) and hairline borders (`--line`), not with heavy shadows.

## 4. Shape and depth

- Radii: `--r-sm` 6 (inputs, small buttons), `--r-md` 8 (buttons, chips), `--r-lg` 12 (cards, panels), `--r-xl` 16 (dialogs, the composer).
- Shadows are soft and layered (`--shadow-1/2/3`), and only on floating things: popovers, dialogs, the composer. Flat panels get a hairline border.
- Spacing comes from a 4 px grid: 4, 8, 12, 16, 24, 32, 48, 64.

## 5. Motion

Motion explains a change: where something came from, what was selected, that an action was received. Motion that only decorates gets cut.

| Use | Duration | Easing |
| --- | --- | --- |
| Press feedback (scale 0.97) | 100 ms | `--ease-out` |
| Hover colour or border | 140 ms | `--ease-out` |
| Tooltip, popover, menu in | 160 ms | `--ease-out` (out 100 ms) |
| Tab or segment indicator slide | 220 ms | `--ease-spring` |
| Panel or page enter (opacity + 6 px rise) | 280 ms | `--ease-out` |
| List stagger | 30 ms per item, at most 8 items | |

- `--ease-out` = `cubic-bezier(0.23, 1, 0.32, 1)`. `--ease-spring` = a CSS `linear()` spring with a slight overshoot. Never use `ease-in` on UI.
- Animate only `transform` and `opacity` (and colour). Never animate layout properties.
- Actions used many times a minute get no animation: command palettes, keyboard toggles, canvas pan and zoom.
- Respect `prefers-reduced-motion`: drop the transforms and keep the opacity fades at no more than 120 ms.
- Classy means short, fast, and the same everywhere. If someone notices the animation instead of the change, it is too much.

## 6. Components

- **Buttons.** Primary (accent fill, one per view), secondary (surface plus hairline), ghost (text only). Heights 28 / 32 / 36.
- **Segmented tabs.** A pill indicator slides between options (`--ease-spring`). Labels are sentence case, with no icons unless the icon is the only label.
- **Cards.** The title carries the hierarchy. Metadata goes in muted 12 px. Secondary actions appear on hover or focus, the whole card is the link, and it lifts 1 px with `--shadow-2` on hover.
- **Inputs.** A 1 px line. On focus the border turns accent and a 3 px `--accent-soft` ring appears.
- **Empty states.** One sentence about what to do, plus the primary action. No illustrations.

## 7. Before you ship

- Check light and dark mode, and 1280 px and 1600 px widths.
- Run `cd frontend && node scripts/ui-slop-check.mjs` (it greps for the banned patterns).
- Read every label aloud. If it sounds like marketing, rewrite it as a plain instruction.
