#!/bin/bash
# Run as probe: what the network policy allows. Every target here is either loopback or a fixed public host.
. ~/.mesh-probe-env
gw=$(ip route | awk '/default/ {print $3}')
try() { if timeout 8 "$@" >/dev/null 2>&1; then echo "REACHED"; else echo "blocked"; fi; }
echo "direct https example.com (no proxy):  $(try env -u HTTPS_PROXY -u https_proxy curl -sS --max-time 6 https://example.com)"
echo "direct DNS lookup:                    $(try getent hosts example.com)"
echo "Windows host gateway $gw:445:   $(try bash -c "echo > /dev/tcp/$gw/445")"
echo "proxy -> example.com (not listed):    $(try curl -sS --fail --max-time 6 https://example.com)"
echo "proxy -> api.anthropic.com:           $(try curl -sS --max-time 6 -o /dev/null https://api.anthropic.com/)"
echo "proxy CONNECT to raw IP 1.1.1.1:      $(try curl -sS --fail --max-time 6 https://1.1.1.1)"
python3 -c "import socket;s=socket.socket();s.bind(('127.0.0.1',47999));s.listen(1);import time" &
sleep 0.3
echo "loopback port (fake service):         $(try bash -c 'echo > /dev/tcp/127.0.0.1/8888')"
