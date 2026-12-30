## What's Changed

### ✨ New Features
- **Angled corners**: Corner can cut a corner of the stock off at an angle, not only round it. Give two distances from the corner, or a distance and an angle, and round the two new corners if you like.
- **Drill speeds for drills**: a tool whose type is Drill in the Tool Library now gets a drill's RPM and plunge on the Drill tab. A 1/8" drill in hardwood starts at 8000 RPM and 30 in/min; it used to get an end mill's 18000 RPM and a slow plunge, which burned the wood. Drill keeps its own RPM, so the other tabs stay at theirs.

### 🔧 Improvements
- **Slower Keyhole starting feeds**: a keyhole bit cuts its full depth at once, so it now starts at about half an end mill's feed, with a gentle plunge.
- **Big patterns**: past 400 copies the preview shows the first copy at a proper size, and enlarging it draws them all (up to 2500). Thanks to stmoha for finding and fixing it.

### 🐛 Bug Fixes
- **Copies no longer overlap with Climb**: patterns cut Outside with Climb and spaced by Gap or Overall, or Circular ones by Inside or Outside Radius, could land on top of each other.
- **Angled slots in inches**, cut Outside and spaced by Gap or Overall, could overlap too.

**Before you cut:** feeds QuickCut filled in before for a drill or keyhole bit are filled in again once. A Feed or Plunge you typed is kept. They are starting points: listen, look at the chips, and adjust.
