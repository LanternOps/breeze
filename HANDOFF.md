| Point | Result |
|---|---|
| T2. After Ctrl+Enter the next letters are commands | fixed now |
| T5. The due date is saved with the years 2, 20 and 202 | fixed now |
| T7. Without the letter shortcuts the queue cannot be walked | fixed now |
| T15. The checklist loses the focus with each tick | fixed now |

Branch: `fix/keys-tickets`, from `origin/fix/shared-parts-joined-23` at `4324d8bbff`. Two commits. No pull request is open. No migration, nothing under `apps/api`.

## How each point works now

**T2.** On sending, the box is empty at once, keeps the focus and takes the next text. The line "Sending…" shows that the reply is on its way.
- The sending succeeds: only the text that was sent is forgotten.
- It fails: the text comes back in front of the new one, with an empty line between them. The caret stays where the person writes.
- The ticket is left, or left and opened again, while it sends: the same holds.
- One send at a time. Ctrl+Enter and the button do nothing until the answer is there, and the new text stays.
- The Send button waits with `aria-disabled` and keeps the focus. The box is named "Reply" or "Internal note".

**T5.** Saved on leaving the field and with Enter. A year before 2000, or a half-typed date, is refused with a sentence and stays in the field. Escape takes the saved date back and stays in the field; a second Escape belongs to the page. The other date of a ticket is the day in the time entry (`TicketQuickTimeEntry.tsx`). It is saved by a button and has its limits already, so nothing was changed there.

**T7.** With the setting off, the arrows and Enter work and letters do not. Home and End go to the first and last row with the setting on or off. `TicketsPage.tsx` needed no change.

**T15.** Each control stays and waits with `aria-disabled`. Names are "Move up / Move down / Edit / Delete: <step>". Where the focus goes:
- Edit opens on the text of the step; Cancel and Save go back to Edit.
- After a deletion: the step that took its place, or the heading of the card.
- After Add: the field for the next step.
- The two template forms: their first field, then the button that opened them.

The question about open steps is a `ConfirmDialog`. It gives the focus back, or to the resolution note after a yes.

## Deviations

1. T2: the finding proposed `readOnly`. The decision says that what is typed meanwhile is a new text, so the box stays writable.
2. T2: if the failed text and the new text have different modes, the two together become an internal note. A note never turns into a public reply by itself.
3. T15: `useListFocus` is used and not `useFocusAfterAction`. The latter goes to the `h1` of a page and the card has none. The title of the card is an `h3` now, so that the focus can go there.
4. T15: after the last step was deleted the card stays open, with "No steps yet.", until the ticket is opened again. Before, it folded to "Add checklist" and the focus had no place.
5. Small things in the same lines: late answers of the checklist no longer reach the next ticket or close another edit; the field that edits a step was named "Add a step" and is named "Step label"; in French (France) the due date was called a date of childbirth in two places and is "Date d’échéance".

## Checks

On the last commit, `1b982db733`:

| Check | Result |
|---|---|
| The whole folder `components/tickets` | 66 of 66 files, 1911 tests passed |
| Every web test that reads the source from disk | 213 of 213 files, 4893 tests passed, 1 todo |
| `npx astro check` in `apps/web` | 0 errors, 0 warnings, 513 hints |
| `pnpm pre-pr` | 70 passed, 0 failed, 0 skipped |

On the first commit only: the folders `components/organizations/record` and `components/layout`, which use these parts. Together with `components/tickets` that was 154 of 154 files, 3217 tests passed.

Not run: API, contract and integration tests, because no route or service changed. No browser was used.

**Seen red before the change, for the right reason:** all four points.
- T2: the focus was lost, the box still held the sent text, a failed text did not come back beside the new one.
- T5: four saves for one typed date; the first one was the year 2.
- T7: ArrowDown did nothing with the setting off; End did nothing in either case.
- T15: the focus was lost after a tick, a move, an edit and a deletion; the names had no step; no dialog was found.
- From the review: four cases in which a ticket is left during a send.

**Review:** one reviewer, one round. It found two faults, both fixed with tests: a reply that came back as unsent text after the ticket was left twice, and a new text that the dock could overwrite. Two older faults that it named are fixed too: a failed dock reply that was gone after the dock was closed, and the French label.

**Left as it was:**
- The due date shows the old value until the server has answered.
- While one change of the checklist is saved, other ticks do nothing.
- In an open ticket, with the focus on no control, the up and down arrows go to the previous and next ticket, also with the setting off.

## To look at in a browser

1. Any open ticket. Slow the network down, write a reply, press Ctrl+Enter and write on ("jake"). The letters stay in the box and no command runs.
2. The same with the network switched off after Ctrl+Enter. The sent text comes back in front of the new one, and the caret does not jump.
3. Steps 1 and 2 in the reply of the dock, on a page that is not a ticket page. Needs a ticket kept open in the dock.
4. A ticket with a due date. Type `06152027` over it and press Tab: one save. Type `06150202` and press Tab: the sentence appears. Press Escape: the old date is back.
5. The same field: take away only the month with Backspace and press Tab. It must be refused and not clear the date. Then choose a day in the calendar and click beside the field: it is saved.
6. Profile: switch the character-key shortcuts off. `/tickets` with three tickets or more: arrows, Home, End and Enter work, `j` does nothing.
7. A ticket with three checklist steps. Tick with Space, move a step down with Enter twice, delete the one in the middle. The focus ring stays visible in the card.
8. The same ticket with open steps: set it to Resolved. A screen reader reads the question; after a yes the note has the focus.
9. A phone width of 375 px: send a reply, and open the question about open steps.

## Decisions for the owner

1. **Two failed texts with different modes become one internal note.** Recommendation: keep it. It is the only way in which nothing is lost and nothing becomes public.
2. **A reply whose answer was lost on the way counts as not sent,** and its text comes back. If the server had saved it, a second press sends it again. This was so before. Recommendation: a key for each send that the API knows again, as work of its own.
3. **A limit for the year in the API** as a second guard (`packages/shared/src/validators/tickets.ts`). Recommendation: yes, with the next change to that file.

## Lines for files of others

**`apps/web/src/locales/*/common.json`, `layout.shortcuts.charKeysOff`** (it says that only Ctrl/Cmd shortcuts work, which is no longer true):
- en: `Character-key shortcuts are off. Ctrl/Cmd shortcuts, the arrow keys, Home, End and Enter still work.`
- de-DE: `Einzeltasten-Kürzel sind deaktiviert. Strg/Cmd-Kürzel, die Pfeiltasten, Pos1, Ende und die Eingabetaste funktionieren weiterhin.`
- es-419: `Los atajos de una sola tecla están desactivados. Los atajos con Ctrl/Cmd, las flechas, Inicio, Fin y Entrar siguen funcionando.`
- fr-FR and fr-CA: `Les raccourcis à touche unique sont désactivés. Les raccourcis Ctrl/Cmd, les flèches, Début, Fin et Entrée fonctionnent toujours.`
- it-IT: `Le scorciatoie a tasto singolo sono disattivate. Le scorciatoie con Ctrl/Cmd, le frecce, Home, Fine e Invio funzionano ancora.`
- pt-BR: `Os atalhos de tecla única estão desativados. Os atalhos com Ctrl/Cmd, as setas, Home, End e Enter continuam funcionando.`
- tr-TR: `Tek tuşlu kısayollar kapalı. Ctrl/Cmd kısayolları, ok tuşları, Home, End ve Enter çalışmaya devam eder.`

**`apps/web/src/locales/*/settings.json`, `characterKeyShortcuts.description`**, in place of the last sentence:
- en: `Ctrl/Cmd+K, the arrow keys, Home, End and Enter are not affected.`
- de-DE: `Strg/Cmd+K, die Pfeiltasten, Pos1, Ende und die Eingabetaste sind nicht betroffen.`
- es-419: `Ctrl/Cmd+K, las flechas, Inicio, Fin y Entrar no se ven afectados.`
- fr-FR and fr-CA: `Ctrl/Cmd+K, les flèches, Début, Fin et Entrée ne sont pas concernés.`
- it-IT: `Ctrl/Cmd+K, le frecce, Home, Fine e Invio non sono interessati.`
- pt-BR: `Ctrl/Cmd+K, as setas, Home, End e Enter não são afetados.`
- tr-TR: `Ctrl/Cmd+K, ok tuşları, Home, End ve Enter etkilenmez.`

**`apps/docs/src/content/docs/features/ticketing.mdx`**
- After "Press `Cmd+Enter` (or `Ctrl+Enter`) to send without leaving the keyboard.": `The box is free for your next text while the reply is being sent. If the sending fails, the reply comes back in front of what you wrote since.`
- At the end of the item "Category, due date, and tags": `A due date is saved when you leave the field or press Enter; Escape takes the old one back.`
- In the table "Keyboard Shortcuts", in place of the row for `j` / `k`: `| `j` / `k`, or the arrow keys | Move down / up the list |` and a new row `| `Home` / `End` | Go to the first / last ticket of the list |`
- After that table: `The arrow keys, Home, End and Enter also work with the character-key shortcuts switched off in your profile.`

## Release note

Tickets are easier to work with the keyboard. You can write on while a reply is being sent, and a reply that could not be sent comes back with what you wrote since. The due date is saved once it is complete. The ticket queue can be walked with the arrow keys, Home and End, also with the letter shortcuts switched off. The checklist keeps your place after each step, and asks about open steps in a dialog.

## Pull request text

**fix(web): writing, walking and ticking in tickets keep the keyboard focus**

Refs #14905

- **Reply:** the box was switched off while a reply was sent, so the focus fell to the page and the next letters ran as commands. It now stays on and takes the next text. A text that could not be sent comes back in front of the new one, also when the ticket was left meanwhile. One send runs at a time. If the failed text and the new one have different visibility, both become an internal note, so a note never becomes public by itself.
- **Due date:** each digit of the year was saved as a date of its own. The field now saves on leaving it and with Enter, refuses a year before 2000 or a half-typed date with a sentence, and Escape takes the old date back.
- **Queue:** the setting "Character-key shortcuts" covers letters, digits and signs. Arrows, Home, End and Enter always work.
- **Checklist:** controls wait with `aria-disabled` and keep the focus. After a deletion the focus goes to the next step. Buttons name their step. The question about open steps is a `ConfirmDialog`.

Tests use real key presses and look at where the focus is afterwards. New texts are in all 8 languages.

Settings: no setting is added or moved.
