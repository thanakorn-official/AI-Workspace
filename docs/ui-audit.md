# UI audit

**Scope and method.** I read the full TSX of `App.tsx`, `Home.tsx`, `Workspace.tsx`, `ChatPage.tsx`, `AgentsPage.tsx`, `TeamsPage.tsx`, `WorkflowsView.tsx` and `SettingsPage.tsx`. I read the shared rules in `src/styles/app.css` and `src/styles/tokens.css` that those screens use: buttons, fields, switch, rail, tabs, notice, dialog, empty state, command and chat cards, search box, segmented control. I did **not** run the app or take screenshots, and I did not read the child components these screens import (`AgentEditor`, `BulkEditor`, `WorkflowEditor`, `Inspector`, `ActivityPanel`, `AgentTree`, `ChatPanel`, `MemoryPanel`). Findings about those are out of scope. Rendered sizes, colour contrast ratios and layout at narrow widths are **unverified**. Rows say "reading" where I inferred from code.

Priority: Critical = blocks use or access; High = frequent friction or an accessibility gap; Medium = inconsistent or confusing; Low = polish.

Status: **Fixed** = changed in this task (CSS/tokens only). **Open** = not changed.

| Screen | Problem | Why it is bad | Fix | Priority | Status |
|---|---|---|---|---|---|
| All | Fields set `outline: none` on focus (command box, chat box, search box) and relied on a 3px `--accent-soft` shadow. | In forced-colors/high-contrast mode shadows are dropped, so no focus indicator shows (WCAG 2.4.7). The soft shadow is also low contrast. | Wrappers and fields now keep a transparent outline plus a stronger `--focus-halo`. Forced-colors rules draw a `Highlight` outline. | Critical | Fixed |
| All | Fields had no hover or `:focus-visible` rule of their own. Only the global `:focus-visible` ring applied. | Keyboard focus on a plain input looked different from the focus-within wrappers. | Added `input/select/textarea` hover, `:focus-visible` and disabled rules. | High | Fixed |
| All | Switch had no hover, focus or disabled style. | The state was not visible for pointer or keyboard users. | Added hover, `:focus-visible` and disabled rules. | High | Fixed |
| All | Disabled opacity was written as literals (`0.5`, `0.6`). | Disabled controls differed between buttons and fields. | One token, `--disabled-opacity`. | Medium | Fixed |
| All | Buttons had hover but no distinct `:active` colour, only a scale. | Primary and danger buttons gave little press feedback. | Added `:active` colours for default, primary and danger buttons, and hover for icon and quiet-danger buttons. | Medium | Fixed |
| App (rail) | Focus ring on rail buttons has `outline-offset: 2px`, and the rail is `overflow-y: auto`. | The ring can be clipped at the container edge. | Added `outline-offset: -2px` for `.rail`, `.tabs`, `.segmented` and `.settings-nav` buttons. | High | Fixed (not verified visually) |
| App (notice) | Toast tone is shown by a 3px left border only (success green, error red). | Colour alone carries the tone. Error toasts do use `role="alert"`. | Add an icon or text prefix per tone. | Medium | Open |
| App (rail) | Collapsed rail (narrow window) hides labels but keeps `title=`. | Reading shows a native `title` tooltip only, which keyboard users do not get. | Add a shared tooltip that shows on focus and hover. | Medium | Open |
| App (floating chat) | Closes with Escape, but `role="dialog"` has no focus trap or focus return. | Reading `FloatingChat`: focus is not moved in or back. | Move focus in on open and back to the logo on close. This is logic, so it is outside this task. | Medium | Open |
| Home | Cards are `button`s inside `li` with `aria-pressed` for pick and click for open. | The same control means two things (open vs pick). Screen readers announce only "pressed". | Separate pick and open, or add a visible checkbox. This is logic. | Medium | Open |
| Home | Search `input` sat in a pill whose inner input had `outline: none`. | Same focus problem as the first row. | Wrapper `:focus-within` ring added. | High | Fixed |
| Home | Empty state is `EmptyState` with one action. | Fine. Loading and error states for `overview` are not shown on this screen. | Add a skeleton or "loading" state while `overview` is null. | Low | Open |
| Workspace | Command box focus ring was a soft shadow only. | Same as the first row. | Fixed with the shared ring. | High | Fixed |
| Workspace | Run actions (Pause, Pause now, Stop, Undo) are all default buttons. Stop and Undo open a `Confirm` with `danger`. | The trigger buttons do not look destructive until the dialog opens. | Use `button-danger-quiet` for Stop and Undo. | Low | Open |
| Workspace | Two tab sets (`.tabs`) with `role="tab"` but no arrow-key handling in the TSX. | Tablist keyboard pattern is incomplete (Tab moves through every tab). | Add roving tabindex and arrow keys. This is logic. | Medium | Open |
| Workspace | Tab buttons only change text colour and a 2px underline when selected. | Selected state is thin. In forced-colors the underline colour was author-set and dropped. | Forced-colors rule gives the selected tab a `Highlight` border. | Medium | Fixed |
| ChatPage | Project `Select` has a visually hidden label and no visible one. | Sighted users see a dropdown with no label. | Add a visible "Project" label. | Low | Open |
| ChatPage | Chat box focus ring same as the command box. | See first row. | Fixed. | High | Fixed |
| AgentsPage | The toolbar has two rows with seven or more controls, five of them `Select`s. | Dense. Active filters are marked only by `data-active` on the pill. | Show a "clear filters" action when any filter is on. | Medium | Open |
| AgentsPage | Bulk bar has up to seven controls in one row, including a `Select`. | Wraps unpredictably on narrow widths. Not verified visually. | Group into primary actions and an overflow menu. | Medium | Open |
| AgentsPage | The page uses `<h2>` for group titles under an `<h1>`. | Heading levels are fine. The Agents, Teams and Workflows tabs do not repeat the page title in the same way (Workflows uses its own `Head`). | Share one `PageHead` component. | Low | Open |
| TeamsPage | Level name is a bare `input` with no visible label, only `aria-label`. | Fine for assistive tech. Sighted users get no label. | Acceptable as inline editing. Add a placeholder if empty. | Low | Open |
| TeamsPage | Icon-only buttons (up, down, remove) use `title` and `aria-label`. | Good. They need a visible hover state, which was missing. | Added `.icon-button` hover. | Medium | Fixed |
| TeamsPage | Unsaved changes are shown as a hint line, and Save is disabled when nothing changed. | Good. No guard when switching teams with unsaved edits (reading `open`). | Confirm before discarding. This is logic. | Medium | Open |
| WorkflowsView | `Head` is rendered in three branches with different props, and the fragments are indented inconsistently. | Easy to drift. | Share one page head. | Low | Open |
| WorkflowsView | Empty list shows a bare hint, not `EmptyState` with a "New workflow" action. | Inconsistent with Home and no-project empty states. | Use `EmptyState`. | Medium | Open |
| SettingsPage | Backup, restore and export buttons share one row and all use the default style. | Restore is destructive but looks the same. The confirm dialog does warn. | Use the danger style for the trigger, or keep the dialog as the guard. | Low | Open |
| SettingsPage | Loading state for CLIs is a plain hint (`cli.checking`). Errors go through `attempt` as a toast. | There is no inline error state for a failed CLI check. | Show an `inline-alert` with a retry. | Medium | Open |
| SettingsPage | Account radios are 16px native radios with `accent-color`. | They are small hit areas. The wrapping `label` helps. Size is unverified. | Keep the label as the target. | Low | Open |
| SettingsPage | Tables (`policy-table`, `import-table`) use `th scope`. | Good. | None. | – | – |
| Dialogs | Backdrop colour was a fixed `rgb(0 0 0 / 38%)`. | Not themed. | Now `--scrim`, defined for light and dark. | Low | Fixed |

## Not done

- Tooltips: there is no shared tooltip component. The app uses native `title=` (I did not count the uses). A real component needs TSX work outside the allowed paths.
- Loading and error states for several lists need component changes, not CSS.
- Contrast ratios of the tokens were not measured.
