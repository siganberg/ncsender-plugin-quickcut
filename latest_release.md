## What's Changed

### ✨ New Features
- **Corner**, a new tool under Tools: rounds one outside corner of the stock to a radius, with X0 Y0 on that corner. Pick the corner on the preview, set Corner Radius and depth, and it cuts one arc per depth like an Arc Slot's center line, then a slim full-depth **Finish Pass** for a clean face. A corner bigger than the slot comes off as an offcut; a smaller one is milled away. Conventional, Climb or Both Ways (tap the arc in the preview).
- **Stock buttons on the Planer**: with Spoilboard Toolbox installed, **Stock** beside Width (X), Height (Y) and Starting Thickness fills in its stock's size and thickness, and sets the Planer's Origin to where Spoilboard Toolbox puts X0 Y0 on the stock.

### 🛠 Improvements
- **Planer edge passes**: the first and last passes now hang over the stock's edge by Overrun or (100 − Stepover)% of the bit, whichever is more, instead of running wholly beside the stock. Every pass takes one stepover, so there's no full-width first pass and no pass cutting only air.
- **Starting feeds** now come from the shared ncsender-feeds library (v0.2.0), the same numbers as the other ncSender plugins. Small bits keep their chip by turning the spindle faster, up to your spindle's maximum (24000 RPM at most).

### 🐛 Fixes
- **Planer spiral**: above a 50% stepover it could leave a strip down the middle unsurfaced, and above about 85% small specks at each turn. Laps are now evenly spaced and end with a pass down the middle.
- Planer on stock narrower than the bit: one pass down its middle.
