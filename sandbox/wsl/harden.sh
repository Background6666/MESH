#!/bin/bash
# One-time hardening of the MESH-Probe WSL distro. Runs as root before automount is switched off.
set -euo pipefail
cat > /etc/wsl.conf <<'EOF'
# MESH-Probe: disposable environment for MESH agent probes. No Windows drives, no Windows programs.
[automount]
enabled = false
mountFsTab = false
[interop]
enabled = false
appendWindowsPath = false
[network]
generateHosts = true
generateResolvConf = true
[boot]
systemd = false
# The Windows driver store and GPU libraries are host shares; agents in this distro need neither.
command = umount -l /usr/lib/wsl/drivers; umount -l /usr/lib/wsl/lib; /usr/local/sbin/mesh-probe-net.sh
[user]
default = probe
EOF
if ! id probe >/dev/null 2>&1; then useradd --create-home --shell /bin/bash probe; fi
passwd --lock probe >/dev/null
gpasswd --delete probe sudo >/dev/null 2>&1 || true
rm -f /etc/sudoers.d/probe
chmod 700 /root
echo "hardened: $(id probe)"
