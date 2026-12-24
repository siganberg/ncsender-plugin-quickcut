## What's Changed

### ✨ New Features
- **Cutter Finish Pass**: an optional slim last pass (off by default). The depth passes stay that far into the waste, then one full-depth pass cuts the kept edge, so a pass that bent into the piece can't leave a step on it. The run note shows how much time it adds, or would add.
- **Cutter Target Size 0**: puts the bit's edge exactly on a line through the origin, for trimming to a line you zeroed on.

### 🔧 Improvements
- **Honeycomb X Count counts columns**, the shifted ones included, as Y Count counts rows. X Count 2 now cuts two columns, not three. Saved patterns load as they cut before.
- **Depth of Cut follows Total Depth**: entering a Total Depth smaller than Depth of Cut fills Depth of Cut again.
- **No Finish Pass for a pen, drag knife or laser** on Cutter and Corner: the field is hidden and the program skips it.

### 🐛 Bug Fixes
- **Star reopens as Star**: opening QuickCut again on the Star tab showed Polygon's fields under a Star title. Thanks to stmoha for finding it.
