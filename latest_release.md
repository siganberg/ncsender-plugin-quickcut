## What's Changed

### ✨ New Features
- **Cut Direction: Climb or Conventional** on Rectangle, Circle, Polygon and Slot, and every shape under them (Trapezoid, Triangle, Arch, Ellipse, Star, Arc Slot). **Climb** is the default: clockwise around a part, counter-clockwise inside a hole or pocket. **Conventional** goes the other way and is gentler on a lighter machine.
- Holding tabs, corner relief, pockets, chamfers and concentric copies all follow the direction, and the bit in the preview goes round the way the program will.

![Cut Direction on the Rectangle tab](https://raw.githubusercontent.com/siganberg/ncsender-plugin-quickcut/main/docs/images/cut-direction.png)

### 🔧 Good to know
- Until now every shape was cut counter-clockwise, so an Outside cut was a conventional cut. With Climb as the default, Outside cuts now go clockwise. Pick Conventional to get the old way back.
- A program saved before this release loads with the direction it was cut in.
- A slot's Center line has a wall on each side, so it has no direction to pick.
