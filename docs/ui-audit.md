# The window: rules and checks

The rules the window follows, and what was measured. The first audit (2.0.0) listed 28 problems; the redesign of
2.6.0 took the old pages away and with them every point that was still open. How each kind was settled is below.

## Rules

- **One place for each thing.** Shell, pages, buttons, fields, dialogs, lists and messages come from `@noah/ui`. What
  only AI Workspace has is in `src/styles` and uses the colours and measures of the package.
- **One blue button on a page:** what is most sensible to press next. Rows have quieter ones. Red is for what cannot
  be undone, and it asks first.
- **State is never told by colour alone.** A dot has a word beside it, a step has a sign or a number in it.
- **Words:** what a button does, in the user's language. A message says what happened and what to do about it.
- **Type** is 12.5 px or larger, and what is pressed is 32 px high or higher (24 px for a link in a line of text).
- **Escape** closes the nearest thing: a menu, then a dialog, then what stands beside the page.
- **No `!important`.** In the contrast themes a button that is a whole row takes its edge off with
  `--button-edge: 0`.

## What the first audit left open, and how it was settled

| Then | Now |
|---|---|
| Tabs without arrow keys, a selected tab that was hard to see | A `Choice` of radio buttons: the arrow keys work by themselves, and the chosen one is a raised tile |
| The conversation opened from the logo, and the focus stayed behind it | `Side` beside the page, opened by a button with a name. The focus goes in and comes back |
| A project's card meant "open" and "pick" at once | The card opens the project, a tick box of its own picks it |
| No loading or error state on several lists | `Bones` while something loads, `Empty` or `Problem` with what to do when there is nothing or it failed |
| Up to seven controls in one row, and no way to clear the filters | The search, two filters and **View**, which counts what is set in it. When nothing is found, one button shows everybody again |
| The bar for several agents broke anywhere | `Several`: what is picked and what can be done with it, in two rows where there is no room for one |
| Unsaved changes of a team were lost without a word | `useUnsaved` asks before anything that would lose them, on every page |
| Three page heads with different props | `TeamPage`, one head for Agents, Teams and Workflows |
| An empty list was a line of grey text | `Empty`, with the button that makes the first one |
| Restore looked like Back up | It opens a question that says what the file holds and what it replaces, with a red button |
| A failed look at a CLI was a message that went away | The CLI's own card says why, and **Check again** is over the cards |
| Tooltips only by mouse | A button that shows only a sign has its name for the keyboard and for a screen reader; what matters is written out |
| Colour alone carried the tone of a message | A sign and a word, and `role="alert"` when something failed |

## What was measured

With the data of an end-to-end run and with trial data, in Thai and English, light and dark:

- **Contrast:** every pair of words and ground reaches 4.5:1, and edges of fields and marks of state 3:1.
- **Any window:** 400 to 1920 px wide, at scales of 100%, 125% and 200%; no page is wider than its window.
- **Keyboard:** every control can be reached and shows where it is; nothing it reaches lies under what stays in view.
- **Names:** every control has one, and every page has one heading of the first level.
- **Contrast themes** (emulated) and **reduced motion:** what is chosen, on or full can still be told.
- **Pressing everything:** each control of every page was pressed once on trial data; none does nothing.

Not tried: a real screen reader, and a contrast theme switched on in Windows itself.
