## What's Changed

### ✨ New Features
- The top views show the pattern's X / Y setting (Spacing, Extent, Overall or Gap) with the number you typed, from where it starts to where it stops. The copies it's measured from are outlined.
- Measurements on the top views sit in lanes outside the copies, clear of each other and of X0 Y0's arrows. The pattern's are above and to the right; the shape's sizes and X0 Y0's offsets are grey, below and to the left. They stay readable when you zoom in.
- Tap a measurement to jump to the field it's typed in. Focusing a pattern X or Y field fades the other measurements.
- The top views also show what the Pattern card's small preview did, so that preview is gone and the Pattern card's fields get the full width:
  - copies whose cuts overlap, tinted in the warning colour;
  - a Circular pattern's radius circle;
  - the overall size in the caption.
- Drag a copy other than the first to turn the pattern. Dragging the first copy still turns the shape.
- Shift: "Offset from origin to" now offers Edge, Center and Shift on Circle, Rectangle (and its kinds), Polygon, Star and Slot. Shift puts the picked origin point at X, Y from X0 Y0 (+X right, +Y back), from any point, the center too. The link button keeps X and Y equal.

### 🐛 Bug Fixes
- Tapping a point on the Rectangle, Trapezoid, Triangle, Ellipse and Arch top views sets the Origin again (changing the kind resets a tapped corner to the center).
- Drill's top view spaced the holes by the typed number in Gap and Overall mode; it now places them as the program does.
- The Jointer's top view keeps its trim lanes clear of the "Top view" caption, and the lane numbers clear of X0 Y0's arrows.
- A blank offset or angle field reads 0 when you leave it.
- Choice buttons that can't be used look greyed out, and a greyed-out Corner Relief can't be changed from its buttons.

### 💄 Improvements
- Polygon's Corner Relief is None / Dog-bone / T-bone buttons, like Rectangle's.
