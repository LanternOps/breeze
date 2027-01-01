# A look before 1.0: the keyboard and the screen reader on the pages of the daily work
## State
Working: shared parts read; header, menu, Ctrl+K, dock and dashboard read and tested. The other pages are being read.

Base: `origin/fix/shared-parts-joined-22` at `99a0e6ac1e`. Nothing in the product was changed.

## Proven so far (numbers and order come with the final version)
- Ctrl+K: with the focus on the third result, Enter opens the first one. The window has no name, Tab leaves it, and Escape drops the focus.
- No page has a way past the menu: there is no "Skip to content".
- Undo messages last five seconds and stand last in the order of Tab. The time runs on while the Undo button has the focus.
- The dock (Help, AI chat) does not take the focus when it opens and loses it when it closes.
- The list of AI models cannot be used with the keyboard.
- The "Stop timer" window disappears while a person types, when one background read fails.
