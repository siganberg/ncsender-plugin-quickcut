## What's Changed

### 🐛 Bug Fixes
- With grblHAL's hard limits on (`$21`) and "Set machine origin to 0" off, Z can't reach machine 0: it stops the homing pull-off (`$27`) short of the switch. A program's move to machine Z0 (Safe Z unset or 0) then stopped with a soft-limit alarm. Safe Z moves now stop at the top of Z travel. ncSender versions that send their own `$SAFEZ` weren't affected.
