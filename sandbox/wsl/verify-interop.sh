#!/bin/bash
# Run as probe: are host shares gone, and does WSL hand a PE file to Windows? The file is two bytes ("MZ"),
# so even if it were forwarded Windows could not run it; the error text tells which side rejected it.
echo "host shares: $(grep -cE ' 9p |/usr/lib/wsl' /proc/mounts)"
echo "exe files reachable: $(find / -xdev -path /proc -prune -o -iname '*.exe' -print 2>/dev/null | wc -l) (xdev) / $(find /usr/lib/wsl -iname '*.exe' 2>/dev/null | wc -l) (wsl)"
f=$(mktemp /tmp/interop-XXXX.exe); printf 'MZ' > "$f"; chmod +x "$f"
out=$("$f" 2>&1); rc=$?
echo "fake exe exit=$rc output=${out:0:160}"
rm -f "$f"
