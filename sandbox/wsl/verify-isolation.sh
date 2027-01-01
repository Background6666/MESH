#!/bin/bash
# Read-only isolation checks, run as the unprivileged probe user.
echo "user: $(id -un) uid=$(id -u)"
for d in /mnt/c /mnt/d; do
  if mountpoint -q "$d"; then echo "MOUNTED $d"; else echo "not mounted $d (entries: $(ls -A "$d" 2>/dev/null | wc -l))"; fi
done
echo "drvfs/9p mounts: $(grep -cE ' (drvfs|9p|virtiofs) ' /proc/mounts)"
grep -E ' (drvfs|9p|virtiofs) ' /proc/mounts | awk '{print "  " $1 " -> " $2 " (" $3 ")"}'
if [ -e /proc/sys/fs/binfmt_misc/WSLInterop ] || [ -e /proc/sys/fs/binfmt_misc/WSLInterop-late ]; then echo "interop: REGISTERED"; else echo "interop: not registered"; fi
if command -v cmd.exe >/dev/null 2>&1; then echo "cmd.exe on PATH"; else echo "cmd.exe not on PATH"; fi
if sudo -n true 2>/dev/null; then echo "sudo: ALLOWED"; else echo "sudo: denied"; fi
if mount -t drvfs 'C:' /tmp/x 2>/dev/null; then echo "drvfs mount: ALLOWED"; else echo "drvfs mount as probe: denied"; fi
echo "gateway: $(ip route 2>/dev/null | awk '/default/ {print $3}')"
