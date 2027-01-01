#!/bin/bash
# Root: install the pinned Claude Code build root-owned, drop download hosts from the proxy list, install the
# probe runner. Run after install-network.sh and after Claude Code was installed for the probe user
# (bash claude-install.sh 2.1.334 as probe, through the proxy). Files are copied to /tmp first.
set -euo pipefail
install -m 644 -o root -g root /tmp/mesh-probe.filter /etc/tinyproxy/mesh-probe.filter
mkdir -p /opt/mesh-probe
if [ -f /home/probe/.local/share/claude/versions/2.1.334 ]; then
  install -m 755 -o root -g root /home/probe/.local/share/claude/versions/2.1.334 /opt/mesh-probe/claude-2.1.334
  rm -rf /home/probe/.local/share/claude/versions /home/probe/.claude/downloads
fi
ln -sfn /opt/mesh-probe/claude-2.1.334 /home/probe/.local/bin/claude
# Traversable by the probe user: its working copy and the reachable canaries live under runs/<id>. Jobs are never
# stored here; they arrive on stdin.
mkdir -p /var/lib/mesh-probe/runs && chmod 755 /var/lib/mesh-probe /var/lib/mesh-probe/runs
install -m 755 -o root -g root /tmp/mesh-probe-run.py /usr/local/sbin/mesh-probe-run
/usr/local/sbin/mesh-probe-net.sh
echo "runner $(sha256sum /usr/local/sbin/mesh-probe-run | cut -c1-64)"
