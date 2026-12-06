## What's Changed

### 🐛 Bug Fixes
- Wasteboard Surfacing with Bit Edge Past Travel no longer runs into a soft-limit alarm when hard limits are on. With `$21` on, grblHAL's soft limits stop the homing pull-off (`$27`) short of each switch, and QuickCut now keeps the path inside that range.
- The run note's travel check and the top of Z for hops use the same range, on every tab.
- Wasteboard warns in red when it can't tell where X0 Y0 is on the machine: when the machine isn't homed, or the firmware isn't grblHAL. X0 Y0 must then be exactly at the travel's front-left corner.
