# UI design system and conventions

This guide covers UI conventions for `apps/web`. The code itself is the source
of truth for concrete values and implementations:

- Theme tokens and type scale: [`apps/web/src/app/globals.css`](../../apps/web/src/app/globals.css)
- Shared UI primitives: [`apps/web/src/components/ui/`](../../apps/web/src/components/ui)
- Workbench pane bounds and layout state: [`apps/web/src/components/workspace/layout.ts`](../../apps/web/src/components/workspace/layout.ts)

Human contributors, coding agents, and external prototyping tools (such as
Claude Design or Figma) should read this guide alongside those files rather than
relying on copied specs.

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
  `border-[var(--input)]`, and `ring-[var(--ring)]`.
  - Keep older tokens (`--border`, `--muted`, `--card`, etc.) out of
    `@theme inline` unless intentionally changing Streamdown's Markdown preview
    styles (see the comment in `globals.css`).
- **Destructive contrast**: avoid using `--destructive` for small error text on
  light surfaces—its current light value does not meet WCAG AA contrast (4.5:1)
  against `--background`. Use `--destructive` with `--destructive-foreground` on
  filled buttons, or show small error text with `--foreground` and a destructive
  icon until a contrast-checked destructive text token is added.
- **Dark mode and touch devices**:
  - Every new or changed surface must work under both light (`:root`) and dark
    (`.dark`) themes.
  - Controls revealed only on hover must remain reachable on touch devices via
    the `hover-none:` custom variant (`@custom-variant hover-none`).

### Type scale

Use the interface type scale defined in
[`apps/web/src/app/globals.css`](../../apps/web/src/app/globals.css) rather
than ad-hoc pixel sizes:

| Utility | Intended use |
| --- | --- |
| `text-caption` | Context chips, subtle metadata, timestamps |
| `text-label` | Compact buttons, filter pills, section headers |
| `text-body` | Default workspace interface copy, menu items, list rows |
| `text-title` | Pane and dialog titles (pair with `font-semibold`) |

Inputs keep `text-sm` and chat answers keep prose sizing. Code, file paths, and
structured key/value values use `font-[family-name:var(--font-code)]`.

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
| `PopoverMenu`, `PopoverMenuItem`, `closePopoverMenu` | `popover-menu.tsx` | Short action menus anchored above their trigger, built on `<details>` with outside-click, focus-leave, and Escape close (with focus return). |
| `PopoverPanel` | `popover-panel.tsx` | A panel of content under its button, such as the notifications: a `role="dialog"` that leaves the page behind usable, with outside-click, focus-leave and Escape close (with focus return), as wide as the screen on a phone. |
| `ModalDialog` | `modal-dialog.tsx` | Native modal `<dialog>` (`showModal()`) with inert background, Tab focus trap, Escape/backdrop close, and focus return. |
| `Input` | `input.tsx` | Standard single-line text and search inputs. |
| `Checkbox` | `checkbox.tsx` | Accessible boolean selection (Radix primitive). |
| `Card` (`CardHeader`, `CardTitle`, `CardDescription`, `CardContent`, `CardFooter`) | `card.tsx` | Bordered surface grouping. |
| `Spinner` | `spinner.tsx` | Inline loading indicators (`sm`, `md`, `lg`). |

When a workspace feature introduces a pattern needed by two or more panels,
extract a reusable primitive under `components/ui/` rather than duplicating
markup across `components/workspace/`.

### Candidate shared patterns

Higher-level structures to extract incrementally as upcoming work touches them:

- **Empty state** (highest priority): consistent layout for empty lists,
  filtered-out results, and first-run callouts.
- **Collapsible sidebar section**: header with count badge, inline actions, and
  bounded scroll height.
- **Filter bar**: conditional search input + quick filter pills.
- **Compact list row**: dense 1–2 line row with status badge, primary toggle,
  and overflow `⋯` menu.

Preview screenshots in CI already cover visual verification across states, so a
separate `/dev/ui` showcase route is not required.

## 3. Workspace layout and interaction conventions

- **Three-pane workbench**: pane visibility, default widths, and resize bounds
  live in [`apps/web/src/components/workspace/layout.ts`](../../apps/web/src/components/workspace/layout.ts)
  and are updated through `useWorkbench()`.
  - Below `lg` (`1024px`), **one pane is visible at a time** via `max-lg:hidden`
    in [`apps/web/src/components/workspace/index.tsx`](../../apps/web/src/components/workspace/index.tsx).
    All three panes stay mounted, so switching panes preserves local state and
    does not run unmount cleanup—keep this in mind when adding `useEffect` hooks
    or keyboard listeners to a pane.
- **Modals**: prefer the shared [`ModalDialog`](../../apps/web/src/components/ui/modal-dialog.tsx)
  (native `<dialog>` opened via `showModal()`, used by `SettingsDialog` and
  `ChatDeleteDialog`):
  - Intercept `onCancel` (`e.preventDefault(); onClose();`) so Escape stays in
    sync with React state.
  - Keep keyboard focus inside the dialog and return focus to the trigger when
    closed.
  - Close on backdrop click (`e.target === e.currentTarget`), keeping `p-0` on
    `<dialog>` so inner padding never triggers a backdrop close.
- **Keyboard, focus, and IME**:
  - Use `aria-pressed` on toggle buttons and `aria-current` on active navigation
    items.
  - For **new or modified** Enter/shortcut handlers in text inputs and editors,
    guard against active IME composition
    (`event.nativeEvent.isComposing || event.keyCode === 229`, matching
    [`skills.tsx`](../../apps/web/src/components/workspace/skills.tsx)). Some
    older Enter handlers (such as `panel-parts.tsx` and
    `experiment-panel.tsx`) do not guard this yet.
  - Keep interactive targets reachable by keyboard without requiring hover.
- **Workspace safety rules**: keep `useWorkspace()` and `useWorkbench()` stable,
  key pending saves by place (never file path alone), and route workspace API
  calls through `apiFetch` / `workspaceFetch` (see [`AGENTS.md`](../../AGENTS.md)).

## 4. Required UI states checklist

Design proposals and UI PRs should explicitly account for each applicable state
and state what each actor can see and do:

- **Empty**: no items yet, and no matches after search/filter.
- **Loading & delayed data**: initial fetch, refresh, and in-flight mutations.
- **Error & conflict**: failed request, offline/read-only fallback, or version
  conflict (`If-Match`).
- **Long content & narrow widths**: long names/descriptions truncating cleanly
  at the minimum explorer and chat widths in
  [`layout.ts`](../../apps/web/src/components/workspace/layout.ts) and in the
  mobile single-pane view (`<1024px`).
- **Themes**: both light and dark modes.
- **Roles, access, and visibility** (see [Workspaces](../specs/workspaces.md#terms) and
  the [restricted-knowledge visibility matrix](../specs/restricted-knowledge.md#who-sees-what)):
  - **Workspace membership**: `Owner`, `Admin`, `Member`.
  - **Content access (UI labels)**: `Can view` (`viewer`), `Can edit` (`editor`),
    `Full access` (`owner`), and `No access`.
  - **Hidden vs. visible-but-locked nodes**: unauthorized nodes normally return
    404/stay hidden, **except** two flows where `role === null` nodes must stay
    visible (see [`knowledge-tree.tsx`](../../apps/web/src/components/workspace/knowledge-tree.tsx)):
    1. A member with a grant only on a descendant still sees the ancestor path.
    2. A workspace `Owner` or `Admin` without a content grant still sees a
       restricted node's name and access roster while its files stay inaccessible.
    Do not hide every node with `role === null`.
  - **Storage mode**: server (PostgreSQL + S3) vs. browser-only local mode.

## 5. Prototypes vs. production implementation

Interactive prototypes (from Claude Design, Figma, or standalone HTML mockups)
are encouraged before large UI changes to align on layout, density, and user
flows.

- Treat prototypes as **disposable specifications**, not drop-in production
  code: do not copy generated HTML/CSS verbatim into `apps/web`.
- Feed this guide, `globals.css`, and `components/ui/` as source material when
  generating prototypes so visual discussions stay close to the real app.
- For multi-panel, new-layout, or major UX proposals, file an issue with the
  **UI proposal** template first so codebase assumptions, visibility/permissions,
  and phased slices are agreed on before implementation.
- For user-visible UI PRs, capture the screens with `shot(page, "<area>/<name>")`
  from [`e2e/shot.ts`](../../e2e/shot.ts) in
  [`e2e/preview.spec.ts`](../../e2e/preview.spec.ts) (browser suite) or
  [`e2e/runs.spec.ts`](../../e2e/runs.spec.ts) (storage suite); see
  [how to name one](testing.md#preview-screenshots). The PR preview
  publisher (`.github/workflows/ui-preview.yml`) collects only what `shot()`
  writes—regular Playwright attachments do not appear in
  the PR comment. On fork PRs, `publish` is skipped; review screenshots from the
  workflow run artifacts instead.
