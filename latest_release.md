## What's Changed

### 🐛 Bug Fixes
- A shape no bigger than the bit is caught at its size field instead of making an empty program. A Circle as wide as the bit (say a 4 mm pocket with a 4 mm bit) says to use Drill for a hole the bit's size; an inside Polygon, Star or Rectangle too small for the bit says there's nothing to cut. Generate waits until it's fixed
- The side view on Circle, Polygon, Slot and Keyhole follows Total Depth, Depth of Cut and the tab height as you type, as Rectangle's did; before, it kept the old depth and pass count until the shape changed
