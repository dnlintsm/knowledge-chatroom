---
name: UI proposal
about: Propose a significant UI or UX change for review before implementation
labels: enhancement
---

<!-- Use this template for multi-panel, layout, or interaction redesigns.
     Goal: align on codebase facts, states, and phased slices before writing code. -->

## Context and problem

<!-- What user workflow is painful or unclear today, and why change it now? -->

## Codebase fact check

<!-- Verify assumptions against `main` before finalizing the proposal. -->

- **Affected UI files / providers**:
- **Affected backend / OpenAPI contracts (or "none — UI only")**:
- **Existing behavior and invariants verified against code** (e.g., configurable `node_types` depth, permission rules, precedence like `chat > user > workspace`, legacy settings):

## Proposed UX

<!-- Describe the layout, key interactions, and explicit non-goals. -->

### Non-goals

-

## Prototype or visual reference

<!-- Link to a clickable prototype (e.g., Claude Design, HTML mockup, Figma) or attach screenshots.
     Remember: prototypes are alignment specs; implementation uses `apps/web/src/components/ui/` and `globals.css`. -->

### State coverage

- [ ] Empty state (first-run and zero search/filter results)
- [ ] Loading and error states
- [ ] Narrow pane (`180–260px` sidebar / `320px` chat) and mobile (`<1024px`)
- [ ] Light and dark themes
- [ ] Role / permission variants (Viewer, Editor, Owner, Restricted, read-only)
- [ ] Keyboard navigation, focus management, and IME input

## UI components and tokens

<!-- Reference `docs/design/SYSTEM.md`. -->

- **Reused primitives from `apps/web/src/components/ui/`**:
- **New or updated shared primitives proposed**:

## Phased rollout and open questions

<!-- Split UI-only slices from API/schema changes when possible. -->

### Proposed phases

1. **Phase 1 (UI-only / smallest reviewable slice)**:
2. **Phase 2 (if applicable)**:

### Open questions for reviewers

-
