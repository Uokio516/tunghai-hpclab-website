#!/bin/sh
# HPC Lab GPU agent installer. Served by the website at /agent/install.sh.
#
#   curl -fsSL https://hpclab.thu.edu.tw/agent/install.sh | sudo sh -s -- --code CODE --name NAME [--place PLACE]
#   ... | sudo sh -s -- --uninstall
#
# Installs one stdlib Python file and one systemd service. Opens no port, changes
# no firewall, driver or other service. Re-running it upgrades the agent and keeps
# the existing enrolment (add --reenroll to register as a new host).
set -eu

SERVER="https://hpclab.thu.edu.tw"
AGENT_SHA256="__AGENT_SHA256__"
CODE="" NAME="" PLACE="" PROXY="" REENROLL=0 UNINSTALL=0
PREFIX=/usr/local/lib/hpclab-agent
CONF_DIR=/etc/hpclab-agent
UNIT=/etc/systemd/system/hpclab-agent.service
USER_NAME=hpclab-agent

say() { printf '%s\n' "hpclab-agent: $*"; }
die() { printf '%s\n' "hpclab-agent: ERROR: $*" >&2; exit 1; }

while [ $# -gt 0 ]; do
  case "$1" in
    --code) CODE="${2:?}"; shift 2 ;;
    --name) NAME="${2:?}"; shift 2 ;;
    --place) PLACE="${2:?}"; shift 2 ;;
    --server) SERVER="${2:?}"; shift 2 ;;
    --proxy) PROXY="${2:?}"; shift 2 ;;
    --reenroll) REENROLL=1; shift ;;
    --uninstall) UNINSTALL=1; shift ;;
    *) die "unknown option $1" ;;
  esac
done

[ "$(id -u)" -eq 0 ] || die "run with sudo"
command -v systemctl >/dev/null 2>&1 && [ -d /run/systemd/system ] || die "systemd is required"

if [ "$UNINSTALL" -eq 1 ]; then
  systemctl disable --now hpclab-agent.service 2>/dev/null || true
  if [ -f "$CONF_DIR/config.json" ] && [ -f "$PREFIX/hpclab_agent.py" ]; then
    HPCLAB_AGENT_CONFIG="$CONF_DIR/config.json" "$(command -v python3)" -B "$PREFIX/hpclab_agent.py" deregister || true
  fi
  rm -f "$UNIT" /usr/local/bin/hpclab-agent; systemctl daemon-reload
  rm -rf "$PREFIX" "$CONF_DIR" /var/lib/hpclab-agent
  say "removed from this host."
  exit 0
fi

PY=$(command -v python3 || true)
[ -n "$PY" ] || die "python3 is required (apt install python3)"
"$PY" -c 'import sys; sys.exit(0 if sys.version_info >= (3, 6) else 1)' || die "python3 3.6 or newer is required"
if [ ! -f "$CONF_DIR/config.json" ] || [ "$REENROLL" -eq 1 ]; then
  [ -n "$CODE" ] && [ -n "$NAME" ] || die "--code and --name are required for a new host"
fi
command -v nvidia-smi >/dev/null 2>&1 || say "warning: nvidia-smi not found; only CPU and memory will be reported until the NVIDIA driver is installed"

TMP=$(mktemp -d); trap 'rm -rf "$TMP"' EXIT INT TERM
URL="$SERVER/agent/hpclab_agent.py"
if command -v curl >/dev/null 2>&1; then curl -fsS --max-time 30 -o "$TMP/agent.py" "$URL"
elif command -v wget >/dev/null 2>&1; then wget -q -T 30 -O "$TMP/agent.py" "$URL"
else "$PY" -c 'import sys,urllib.request;open(sys.argv[2],"wb").write(urllib.request.urlopen(sys.argv[1],timeout=30).read())' "$URL" "$TMP/agent.py"
fi
GOT=$("$PY" -c 'import hashlib,sys;print(hashlib.sha256(open(sys.argv[1],"rb").read()).hexdigest())' "$TMP/agent.py")
case "$AGENT_SHA256" in __*) say "warning: installer not served by the website; checksum not verified" ;;
  *) [ "$GOT" = "$AGENT_SHA256" ] || die "agent download is corrupt (checksum mismatch); try again" ;; esac

getent passwd "$USER_NAME" >/dev/null 2>&1 || useradd --system --user-group --no-create-home --shell /usr/sbin/nologin "$USER_NAME"
GROUP=$(id -gn "$USER_NAME")
# nvidia-smi needs the device nodes; on hosts that restrict them to a group, join it.
for g in video render; do getent group "$g" >/dev/null 2>&1 && usermod -aG "$g" "$USER_NAME" 2>/dev/null || true; done

install -d -m 0755 "$PREFIX"
install -m 0644 "$TMP/agent.py" "$PREFIX/hpclab_agent.py"
install -d -m 0750 -o root -g "$GROUP" "$CONF_DIR"

if [ ! -f "$CONF_DIR/config.json" ] || [ "$REENROLL" -eq 1 ]; then
  # --opt=value: a value that starts with "-" is still taken as the value.
  set -- enroll "--server=$SERVER" "--code=$CODE" "--name=$NAME"
  [ -n "$PLACE" ] && set -- "$@" "--place=$PLACE"
  [ -n "$PROXY" ] && set -- "$@" "--proxy=$PROXY"
  [ "$REENROLL" -eq 1 ] && set -- "$@" --force
  HPCLAB_AGENT_CONFIG="$CONF_DIR/config.json" "$PY" -B "$PREFIX/hpclab_agent.py" "$@" || die "enrolment failed (see message above)"
else
  say "keeping existing enrolment ($CONF_DIR/config.json)"
fi
chown "$USER_NAME:$GROUP" "$CONF_DIR/config.json"; chmod 0600 "$CONF_DIR/config.json"

cat >"$TMP/unit" <<EOF
[Unit]
Description=HPC Lab GPU agent (reports to the lab website)
After=network-online.target
Wants=network-online.target
StartLimitIntervalSec=0

[Service]
Type=simple
User=$USER_NAME
Group=$GROUP
Environment=HPCLAB_AGENT_CONFIG=$CONF_DIR/config.json
ExecStart=$PY -B $PREFIX/hpclab_agent.py run
Restart=always
RestartSec=10
StateDirectory=hpclab-agent
NoNewPrivileges=true
ProtectSystem=strict
ProtectHome=true
PrivateTmp=true
ReadOnlyPaths=$CONF_DIR
RestrictAddressFamilies=AF_INET AF_INET6 AF_UNIX AF_NETLINK
MemoryMax=96M
CPUQuota=15%
TasksMax=32
UMask=0077

[Install]
WantedBy=multi-user.target
EOF
install -m 0644 "$TMP/unit" "$UNIT"
cat >"$TMP/cli" <<EOF
#!/bin/sh
# sudo hpclab-agent status | once | collect | version
[ "\$(id -u)" -eq 0 ] || { echo "run with sudo"; exit 1; }
exec runuser -u $USER_NAME -- env HPCLAB_AGENT_CONFIG=$CONF_DIR/config.json $PY -B $PREFIX/hpclab_agent.py "\$@"
EOF
install -m 0755 "$TMP/cli" /usr/local/bin/hpclab-agent
systemctl daemon-reload
systemctl enable hpclab-agent.service >/dev/null 2>&1
systemctl restart hpclab-agent.service
sleep 3
systemctl is-active --quiet hpclab-agent.service || die "service did not start: journalctl -u hpclab-agent -n 30"

say "installed and running. Check any time with:"
say "  sudo hpclab-agent status"
say "Manage this host (rename, hide, delete) at $SERVER/nodes."
