## What's Changed

### ⚡ Faster on slow machines
- Typing is quicker, most of all on a Raspberry Pi: QuickCut no longer re-measures every label menu and renames every - / + button on each key. On a Pi 5, a key in Circle went from about 370 ms to 290 ms (median), and the slow spikes are gone.
- New **Preview Motion** setting in Help:
  - **Auto** (the default) picks Smooth, or Low Power on a small board such as a Raspberry Pi, or when the screen can't keep up.
  - **Smooth** runs the preview animations at the screen's rate, as before.
  - **Low Power** moves them 15 times a second, about a third of the work. On a Pi 5, QuickCut open on a pattern went from about two cores to under one.
  - **Still** stops them.

### 🐛 Bug Fixes
- Side view: the hole no longer opens before the bit gets there. It now follows the bit's tip down into the stock.
