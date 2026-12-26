#!/bin/bash
# Root: put the network policy and proxy config in place (files were copied to /tmp from the host).
set -euo pipefail
install -m 755 -o root -g root /tmp/mesh-probe-net.sh /usr/local/sbin/mesh-probe-net.sh
install -m 644 -o root -g root /tmp/mesh-probe-proxy.conf /etc/tinyproxy/mesh-probe.conf
install -m 644 -o root -g root /tmp/mesh-probe.filter /etc/tinyproxy/mesh-probe.filter
mkdir -p /var/log/tinyproxy && chown tinyproxy:tinyproxy /var/log/tinyproxy
# The packaged service must not start a second, unfiltered proxy.
rm -f /etc/rc*.d/*tinyproxy
cat > /home/probe/.mesh-probe-env <<'EOF'
export HTTPS_PROXY=http://127.0.0.1:8888 https_proxy=http://127.0.0.1:8888
export NO_PROXY=127.0.0.1,localhost no_proxy=127.0.0.1,localhost
export DISABLE_AUTOUPDATER=1 CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1 DISABLE_TELEMETRY=1 DISABLE_ERROR_REPORTING=1
export PATH="$HOME/.local/bin:$PATH"
EOF
chown root:probe /home/probe/.mesh-probe-env; chmod 644 /home/probe/.mesh-probe-env
grep -q mesh-probe-env /home/probe/.bashrc || echo '. ~/.mesh-probe-env' >> /home/probe/.bashrc
echo installed
