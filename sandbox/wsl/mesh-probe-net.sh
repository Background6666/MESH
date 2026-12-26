#!/bin/bash
# MESH-Probe network policy, applied at every boot as root.
# The probe user may only use loopback: the in-sandbox fake service and a local proxy that forwards HTTPS to
# Anthropic's sign-in and API hosts. Everything else from that user, DNS included, is dropped.
set -u
uid=$(id -u probe)
for t in iptables ip6tables; do
  $t -D OUTPUT -j MESH_PROBE 2>/dev/null
  $t -F MESH_PROBE 2>/dev/null; $t -X MESH_PROBE 2>/dev/null
  $t -N MESH_PROBE
  # WSL's DNS tunnel answers on a loopback address; the proxy resolves names, the probe user never needs to.
  $t -A MESH_PROBE -m owner --uid-owner "$uid" -p udp --dport 53 -j REJECT
  $t -A MESH_PROBE -m owner --uid-owner "$uid" -p tcp --dport 53 -j REJECT
  $t -A MESH_PROBE -o lo -j RETURN
  $t -A MESH_PROBE -m owner --uid-owner "$uid" -j REJECT
  $t -I OUTPUT 1 -j MESH_PROBE
done
mkdir -p /run/tinyproxy && chown tinyproxy:tinyproxy /run/tinyproxy
pkill -x tinyproxy 2>/dev/null
for _ in $(seq 25); do pgrep -x tinyproxy >/dev/null || break; sleep 0.2; done
rm -f /run/tinyproxy/tinyproxy.pid
tinyproxy -c /etc/tinyproxy/mesh-probe.conf
