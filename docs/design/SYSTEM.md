# UI design system and conventions

This document is the repository-owned reference for frontend work in `apps/web`.
Human contributors, coding agents, and external prototyping tools (such as Claude
Design or Figma) should treat this file—together with
[`apps/web/src/app/globals.css`](../../apps/web/src/app/globals.css) and
[`apps/web/src/components/ui/`](../../apps/web/src/components/ui)—as the single
source of truth.

> **Status: Draft for team discussion.** Rules and candidate shared patterns below
> are intended to be refined through review before being treated as hard gates.

## 1. Tokens and typography

All colors, surfaces, radii, fonts, and interface text sizes come from
[`apps/web/src/app/globals.css`](../../apps/web/src/app/globals.css). Do not
introduce hardcoded hex/RGB colors in components unless adding a documented
semantic token for both light and dark themes.

### Theme tokens

- **Tailwind theme utilities (`@theme inline`)**: prefer `bg-brand`,
  `text-brand-foreground`, `text-brand-text`, `bg-brand-tint`, and
  `bg-surface-raised` over arbitrary `var(...)` brackets.
- **Semantic CSS variables**: use `bg-[var(--background)]`,
  `text-[var(--foreground)]`, `bg-[var(--card)]`, `bg-[var(--secondary)]`,
  `text-[var(--muted-foreground)]`, `border-[var(--border)]`,
  `border-[var(--input)]`, `ring-[var(--ring)]`, and
  `text-[var(--destructive)]`.
  - Keep older tokens (`--border`, `--muted`, `--card`, etc.) out of
    `@theme inline` unless intentionally changing Streamdown's Markdown preview
    styles (see the comment in `globals.css`).
- **Dark mode and touch devices**:
  - Every new or changed surface must work under both light (`:root`) and dark
    (`.dark`) themes.
  - Controls revealed only on hover must remain reachable on touch devices via
    the `hover-none:` custom variant (`@custom-variant hover-none`).

### Type scale

Use the interface type scale defined in `globals.css` rather than ad-hoc pixel
sizes:

| Utility | Size | Intended use |
| --- | --- | --- |
| `text-caption` | `0.6875rem` (11px) | Context chips, subtle metadata, timestamps |
| `text-label` | `0.75rem` (12px) | Compact buttons, filter pills, section headers |
| `text-body` | `0.8125rem` (13px) | Default workspace interface copy, menu items, list rows |
| `text-title` | `0.9375rem` (15px) | Pane and dialog titles (pair with `font-semibold`) |

Inputs keep `text-sm` (14px) and chat answers keep prose sizing. Code, file
paths, and structured key/value values use `font-[family-name:var(--font-code)]`.

## 2. Shared UI primitives

Reuse the primitives in [`apps/web/src/components/ui/`](../../apps/web/src/components/ui)
instead of hand-rolling raw `<button>`, `<input>`, or popover markup:

| Primitive | File | When to use |
| --- | --- | --- |
| `Button`, `buttonVariants` | `button.tsx` | Primary/secondary/outline/ghost/destructive actions, and `variant="quiet"` `size="xs"` for dense inline controls (`aria-pressed` for toggles). |
| `IconButton`, `iconButtonVariants` | `icon-button.tsx` | Icon-only toolbar (`ghost`) or primary surface (`brand`) actions. Always provide `aria-label`. |
| `Badge`, `badgeVariants` | `badge.tsx` | Compact pill labels for status, source, or role (`default`, `secondary`, `outline`). |
| `Chip`, `chipVariants` | `chip.tsx` | Read-only context tags (`context`), inline labels (`label`), or clickable prompt suggestions (`suggestion`, using `chipVariants` on `<button>`). |
| `SegmentedControl`, `SegmentedControlItem` | `segmented-control.tsx` | Switching between views of one surface (`role="group"` with required `aria-label`). |
| `PopoverMenu`, `PopoverMenuItem`, `closePopoverMenu` | `popover-menu.tsx` | Short action menus built on `<details>` with built-in Escape close and focus return. |
| `Input` | `input.tsx` | Standard single-line text and search inputs. |
| `Checkbox` | `checkbox.tsx` | Accessible boolean selection (Radix primitive). |
| `Card` (`CardHeader`, `CardTitle`, `CardDescription`, `CardContent`, `CardFooter`) | `card.tsx` | Bordered surface grouping. |
| `Spinner` | `spinner.tsx` | Inline loading indicators (`sm`, `md`, `lg`). |

When a new workspace feature needs a pattern that appears in two or more panels,
prefer extracting a reusable primitive under `components/ui/` rather than
duplicating markup across `components/workspace/`.

### Candidate shared patterns (planned / open for discussion)

The workspace panels currently repeat a few higher-level structures that are
candidates for shared primitives in follow-up PRs:

- **Modal dialog**: standardizing the native `<dialog>` wrapper (currently
  implemented in `settings.tsx`).
- **Collapsible sidebar section**: header with count badge, inline actions, and
  bounded scroll height.
- **Filter bar**: conditional search input + quick filter pills.
- **Compact list row**: dense 1–2 line row with status badge, primary toggle,
  and overflow `⋯` menu.
- **Empty state**: consistent layout for empty lists, filtered-out results, and
  first-run callouts.

## 3. Workspace layout and interaction conventions

- **Three-pane workbench**: pane visibility and widths live in
  [`apps/web/src/components/workspace/layout.ts`](../../apps/web/src/components/workspace/layout.ts)
  and are updated through `useWorkbench()`.
  - Default widths: `explorer` `260px` (resizable `180px–480px`), `editor`
    flexible center pane, `chat` `420px` (resizable `320px–760px`).
  - Below `1024px`, one pane renders at a time (`mobilePane`).
- **Modals**: prefer native `<dialog>` opened via `showModal()` (see
  `SettingsDialog` in
  [`apps/web/src/components/workspace/settings.tsx`](../../apps/web/src/components/workspace/settings.tsx)):
  - Intercept `onCancel` (`e.preventDefault(); onClose();`) so Escape stays in
    sync with React state.
  - Keep keyboard focus inside the dialog and return focus to the trigger when
    closed.
  - Close on backdrop click (`e.target === e.currentTarget`).
- **Keyboard, focus, and IME**:
  - Use `aria-pressed` on toggle buttons and `aria-current` on active navigation
    items.
  - Guard Enter/shortcut handlers against active IME composition
    (`event.nativeEvent.isComposing`) in text inputs and editors.
  - Keep interactive targets reachable by keyboard without requiring hover.
- **Workspace safety rules**: keep `useWorkspace()` and `useWorkbench()` stable,
  key pending saves by place (never file path alone), and route workspace API
  calls through `apiFetch` / `workspaceFetch` (see [`AGENTS.md`](../../AGENTS.md)).

## 4. Required UI states checklist

Design proposals and UI PRs should explicitly account for each applicable state:

- **Empty**: no items yet, and no matches after search/filter.
- **Loading & delayed data**: initial fetch, refresh, and in-flight mutations.
- **Error & conflict**: failed request, offline/read-only fallback, or version
  conflict (`If-Match`).
- **Long content & narrow widths**: long names/descriptions truncating cleanly
  at `180px–260px` sidebar width, `320px` chat width, and `<1024px` mobile view.
- **Themes**: both light and dark modes.
- **Roles & modes**: Viewer vs. Editor vs. Owner/Admin, Restricted nodes (404 /
  hidden where unauthorized), and server vs. browser-only storage mode.

## 5. Prototypes vs. production implementation

Interactive prototypes (from Claude Design, Figma, or standalone HTML mockups)
are encouraged before large UI changes to align on layout, density, and user
flows.

- Treat prototypes as **disposable specifications**, not drop-in production
  code: do not copy generated HTML/CSS verbatim into `apps/web`.
- Feed this document, `globals.css`, and `components/ui/` as source material
  when generating prototypes so visual discussions stay close to the real app.
- For major UI proposals, file an issue with the **UI proposal** template first
  so codebase assumptions, permissions, and phased slices are agreed on before
  implementation.
- For user-visible UI PRs, add or update a `shot()` step in
  [`e2e/preview.spec.ts`](../../e2e/preview.spec.ts) (or the relevant E2E spec)
  so reviewers can inspect the changed states in the automated PR preview.
