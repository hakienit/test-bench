---
name: ui-screen
description: >
  Builds or changes a page or dialog in apps/web/src with the house design system, covering the four states,
  permissions, error messages, accessibility and tests. Use when the frontend engineer implements any screen.
---

Purpose: a screen that reuses `@test-bench/ui`, handles every state, and leaves local mode unchanged.

1. Read the spec and the API contract, then the closest page in `apps/web/src/pages/` (`members.tsx` is a small model).
2. Compose from `@test-bench/ui` (`packages/ui/src/index.ts`): `PageHeader`, `Panel`, `SectionLabel`, `Button`, `TextField`, `Checkbox`, `Switch`, `Select`, `Dialog`, `DialogTrigger`, `Table`/`Column`/`Row`/`Cell`, `Tabs`, `Menu`, `Badge`, `ProgressBar`, `SegmentedControl`, `ChoiceChips`, `StatusIcon`. From `apps/web/src/components.tsx` use `LoadState`, `FormDialog`, `ConfirmDialog`, `useFormSubmit`. Add a component to `packages/ui` only if two screens need it.
3. Style with Tailwind v4 and the semantic tokens of `packages/ui/src/styles.css` only: `canvas`, `surface`, `surface-muted`, `border`, `border-strong`, `fg`, `fg-muted`, `fg-subtle`, `heading`, `accent`, `accent-subtle`, `on-accent`, `focus`, `success*`, `warning*`, `danger*` (text: `danger-fg`), `info-subtle`, `ai`, `ai-subtle`. No raw hex or palette colours; dark mode follows from the tokens.
4. Load with `useResource(load, key)` (`hooks.ts`); the key names what is loaded, so include the project ID. Keep calls in `api*.ts`, not in the page.
5. Four states in one fixed region: loading (`Loading…`), empty (say what to do next), error (`role="alert"`, text from `errorMessage(error)`), refused. Keep headers and controls mounted while loading and reserve room for messages that appear after an action, so nothing jumps.
6. Refused: hide or disable what `can(projectId, "<permission>")` from `useMe()` denies, and still show a message for a 403 `forbidden`. `can` is always true on a local instance, so local pages render exactly as before; hosted-only parts check `hosted`. The server decides; hiding is not protection.
7. Map every new server error code in `MESSAGES` (`apps/web/src/api.ts`; hosted codes are added in `api-accounts.ts`) with a plain sentence saying what to do. No raw codes on screen.
8. Test with vitest (`*.test.tsx` in `apps/web/src`): stub `fetch` as `app.test.tsx` does (`stubServer`, answer `GET /me`), render, query with `getByRole` / `getByLabelText`, drive with `userEvent`, assert the states and one refused role.
9. Run `pnpm --filter @test-bench/web typecheck`, then `test`, then `build`. Report failures with their output.

Deeper UX rules: the global `ui-ux-pro-max` skill (`~/.claude/skills/ui-ux-pro-max/SKILL.md`, if installed). The house design system wins over its styles and palettes; never persist its output.

Checklist (WCAG 2.2 AA)
- [ ] Every input has a visible label or `aria-label`; icon-only buttons have names; decorative icons `aria-hidden="true"`.
- [ ] Everything works by keyboard; dialogs (use `Dialog`) trap and restore focus; no hover-only actions.
- [ ] Focus visible (`focusRing` from `@test-bench/ui`); one `h1` via `PageHeader`; status never by colour alone.
- [ ] Contrast from token pairs (`fg` on `surface`, `danger-fg` on `danger-subtle`); targets at least 24 px.
- [ ] Four states, refused role, local mode unchanged, new codes in `MESSAGES`.

Pitfalls
- No bare `<button>`/`<input>`; the React Aria based components carry labels and focus.
- `LoadState` shows the loading text only while there is no data; a reload keeps old rows, do not blank them.
- Change the `useResource` key with the project, or the old project's data flashes.
- A new API route with no rule in `apps/server/src/access.ts` is admin-only; tell the EM for the backend engineer, do not work around it.
