#!/usr/bin/env bash
# Hardens a fresh Hetzner Cloud server (Debian 12/13, Ubuntu 22.04/24.04) for
# a MindooDB server (behind Caddy). Run it first, as root, before install.sh.
# Safe to run again; answers are kept in /etc/mindoodb-serversetup/serversetup.env.
#
# Looking for the script of this name that sets up the server itself with
# Docker? That is docker-setup.sh now; "serversetup.sh --update" still calls it.
#
#   sudo ./serversetup.sh            set up or update everything (default)
#   sudo ./serversetup.sh client     print the WireGuard config for the Mac again
#   sudo ./serversetup.sh status     show tunnel, firewall, SSH and update state
#   sudo ./serversetup.sh confirm    keep SSH on the tunnel (stops the rollback timer)
#   sudo ./serversetup.sh rollback   SSH on all addresses again (still key-only)
#
# What it does on a server of its own:
#   * WireGuard server wg0 (10.11.0.1/24, UDP 51820) with one peer, the admin's
#     Mac (10.11.0.2); the network is a setting (WG_NET). The Mindoo gateways
#     use 10.8.0.0/24 (MindooMail), 10.9.0.0/24 (media) and 10.10.0.0/24
#     (events), so the Mac can keep a tunnel to each. Mac keys: pass its public key in
#     WG_CLIENT_PUBLIC_KEY, or let the script generate a key pair and print a
#     complete client config.
#   * An admin user with sudo and the SSH key Hetzner put into root's
#     authorized_keys. SSH: keys only, no root login, only that user.
#   * SSH listens only on the WireGuard address, but only after you have logged
#     in over the tunnel once (the script waits for that connection), and with
#     a rollback timer: unless you run `confirm` within ROLLBACK_SECONDS, SSH
#     opens on all addresses again.
#   * Host firewall (nftables, own table, does not touch Docker's rules).
#     Inbound only 443/tcp (HTTPS, Caddy), 80/tcp (redirect to HTTPS),
#     51820/udp (WireGuard), ICMP, and 22/tcp on wg0. Never public: the
#     server's own port 1661 (Caddy reaches it on 127.0.0.1).
#   * unattended-upgrades with automatic reboot at night; Docker from Docker's
#     apt repository.
#
# On a host that already runs a Mindoo gateway (CO_LOCATED=auto finds
# its serversetup state in /etc/*-serversetup or a WireGuard interface this
# script did not create): the tunnel, SSH, the admin user, the firewall table
# and the update settings stay as that gateway's serversetup.sh made them.
# This script then only checks that its firewall lets 80/443 in and prints the
# command for that script if not, and installs Docker if missing. SSH to the
# host keeps going over the existing tunnel. See README-server.md.
#
# Settings (environment; kept for the next run):
#   CO_LOCATED=auto               auto | yes | no (no: set up as if alone)
#   ADMIN_USER=mindoodbadmin      sudo user to create
#   ADMIN_SSH_KEY="ssh-ed25519 …" key(s) for that user; default: root's keys
#   ADMIN_PASSWORD=…              console/sudo password; default: generated once
#   SUDO_NOPASSWD=no              yes: sudo without password
#   WG_NET=10.11.0.0/24           tunnel network: the server gets .1, the Mac .2
#                                 (not saved itself; it sets the next three)
#   WG_SERVER_IP=10.11.0.1  WG_CLIENT_IP=10.11.0.2  WG_PREFIX=24
#                                 the same, one by one (they win over WG_NET)
#   WG_PORT=51820
#   WG_CLIENT_NAME=mac            name of the peer (file and comment)
#   WG_CLIENT_PUBLIC_KEY=…        the Mac's public key (no private key on the server)
#   WG_ENDPOINT=203.0.113.10      address the Mac connects to; default: detected
#   HTTPS_PORT=443                Caddy (TLS)
#   HTTP_PORT=80                  Caddy's redirect to HTTPS; empty: closed
#   EXTRA_TCP_PORTS=""  EXTRA_UDP_PORTS=""   more public ports or ranges
#   SSH_LOCKDOWN=auto             auto: after a login over the tunnel; force: now;
#                                 no: leave SSH on all addresses (keys only)
#   WG_WAIT=600                   seconds to wait for that login (0: do not wait)
#   ROLLBACK_SECONDS=600          0: no rollback timer
#   AUTO_REBOOT=yes  AUTO_REBOOT_TIME=04:30
#   INSTALL_DOCKER=yes
#   INITIAL_UPGRADE=yes           first run only: apt-get full-upgrade (non-interactive)
#                                 before anything else; no: leave the packages as they are
#   SET_HOSTNAME=""               the Linux host name to set (hostnamectl, the 127.0.1.1
#                                 line in /etc/hosts, cloud-init told to keep it), e.g. the
#                                 server's public name; empty: unchanged. Neither is saved.
#                                 Both are skipped next to a gateway.
#
# Changing the tunnel addresses later (e.g. WG_NET=10.13.0.0/24) while SSH is
# already on the tunnel: the old addresses stay up next to the new ones until
# you run `confirm` from a login over the new address (or the rollback timer
# opens SSH on all addresses again), so the session you run it from survives.
set -euo pipefail
umask 077

# Product profile. The rest of the script is the same as serversetup.sh of the
# Mindoo gateways (mail, media, events) except for the ports, the tunnel
# network and the texts that depend on these.
PRODUCT="MindooDB server"
PREFIX=mindoodb
DEFAULT_ADMIN_USER=mindoodbadmin
DEFAULT_WG_NET=10.11.0
SERVICE_PORT=1661

STATE_DIR=/etc/$PREFIX-serversetup
STATE_FILE=$STATE_DIR/serversetup.env
LOCK_FLAG=$STATE_DIR/ssh-on-tunnel
RENUMBER_FILE=$STATE_DIR/renumber.env
FIREWALL_FILE=$STATE_DIR/firewall.nft
INSTALLED_SELF=/usr/local/sbin/$PREFIX-serversetup
SSHD_HARDENING=/etc/ssh/sshd_config.d/00-$PREFIX-hardening.conf
SSHD_LISTEN=/etc/ssh/sshd_config.d/01-$PREFIX-listen.conf
FIREWALL_UNIT=$PREFIX-firewall
ROLLBACK_UNIT=$PREFIX-ssh-rollback
WG_IF=wg0
WG_DIR=/etc/wireguard
NFT_TABLE=${PREFIX//-/_}_host

SAVED_VARS="ADMIN_USER SUDO_NOPASSWD WG_PORT WG_SERVER_IP WG_CLIENT_IP WG_PREFIX
WG_CLIENT_NAME WG_CLIENT_PUBLIC_KEY WG_ENDPOINT HTTPS_PORT HTTP_PORT
EXTRA_TCP_PORTS EXTRA_UDP_PORTS SSH_LOCKDOWN ROLLBACK_SECONDS AUTO_REBOOT
AUTO_REBOOT_TIME INSTALL_DOCKER CO_LOCATED"

say()  { printf '\n\033[1m%s\033[0m\n' "$*"; }
info() { printf '  %s\n' "$*"; }
warn() { printf '\033[33mWARNING:\033[0m %s\n' "$*" >&2; }
die()  { printf '\033[31mERROR:\033[0m %s\n' "$*" >&2; exit 1; }
interactive() { [ -t 0 ] && [ -t 1 ]; }

# --- settings -----------------------------------------------------------------

# Variables that may be set to the empty string on purpose (empty = closed).
EMPTY_OK="WG_CLIENT_PUBLIC_KEY WG_ENDPOINT HTTP_PORT EXTRA_TCP_PORTS EXTRA_UDP_PORTS"

# Sets $1 to $2 unless the caller set it; an explicit empty value counts for
# the variables in EMPTY_OK.
default() {
  local name=$1 value=$2
  if [[ " ${EMPTY_OK//$'\n'/ } " == *" $name "* ]]; then
    [ -n "${!name+x}" ] || printf -v "$name" '%s' "$value"
  else
    [ -n "${!name:-}" ] || printf -v "$name" '%s' "$value"
  fi
}

load_settings() {
  [ -z "${WG_NET:-}" ] || apply_wg_net
  PREV_WG_SERVER_IP="" PREV_WG_CLIENT_IP="" PREV_WG_PREFIX=""
  if [ -f "$STATE_FILE" ]; then
    local line key value
    while IFS= read -r line; do
      key=${line%%=*} value=${line#*=}
      [[ " ${SAVED_VARS//$'\n'/ } " == *" $key "* ]] || continue
      case $key in WG_SERVER_IP|WG_CLIENT_IP|WG_PREFIX) printf -v "PREV_$key" '%s' "$value" ;; esac
      [ -n "${!key+x}" ] || printf -v "$key" '%s' "$value"
    done < "$STATE_FILE"
  fi
  default ADMIN_USER "$DEFAULT_ADMIN_USER"
  default SUDO_NOPASSWD no
  default WG_PORT 51820
  default WG_SERVER_IP $DEFAULT_WG_NET.1
  default WG_CLIENT_IP $DEFAULT_WG_NET.2
  default WG_PREFIX 24
  default WG_CLIENT_NAME mac
  default WG_CLIENT_PUBLIC_KEY ""
  default WG_ENDPOINT ""
  default HTTPS_PORT 443
  default HTTP_PORT 80
  default EXTRA_TCP_PORTS ""
  default EXTRA_UDP_PORTS ""
  default SSH_LOCKDOWN auto
  default ROLLBACK_SECONDS 600
  default AUTO_REBOOT yes
  default AUTO_REBOOT_TIME 04:30
  default INSTALL_DOCKER yes
  default CO_LOCATED auto
  if [ -z "${WG_WAIT:-}" ]; then
    if interactive; then WG_WAIT=600; else WG_WAIT=0; fi
  fi
  validate_settings
  compute_ports
  load_renumber
}

ip_to_int() {
  local a b c d
  IFS=. read -r a b c d <<< "$1"
  echo $(( (a << 24) | (b << 16) | (c << 8) | d ))
}

int_to_ip() {
  echo "$(( ($1 >> 24) & 255 )).$(( ($1 >> 16) & 255 )).$(( ($1 >> 8) & 255 )).$(( $1 & 255 ))"
}

# WG_NET=10.11.0.0/24 -> server .1, Mac .2, prefix 24, unless set one by one.
apply_wg_net() {
  [[ $WG_NET =~ ^([0-9]{1,3}\.){3}[0-9]{1,3}/([0-9]{1,2})$ ]] || die "WG_NET '$WG_NET' must look like 10.11.0.0/24"
  local prefix=${WG_NET#*/} net
  [ "$prefix" -ge 8 ] && [ "$prefix" -le 30 ] || die "WG_NET: prefix must be 8..30"
  net=$(( $(ip_to_int "${WG_NET%/*}") & (0xFFFFFFFF << (32 - prefix)) & 0xFFFFFFFF ))
  [ -n "${WG_SERVER_IP:-}" ] || WG_SERVER_IP=$(int_to_ip $((net + 1)))
  [ -n "${WG_CLIENT_IP:-}" ] || WG_CLIENT_IP=$(int_to_ip $((net + 2)))
  [ -n "${WG_PREFIX:-}" ] || WG_PREFIX=$prefix
}

is_port() { [[ $1 =~ ^[0-9]+$ ]] && [ "$1" -ge 1 ] && [ "$1" -le 65535 ]; }

# A port or a range "low-high".
is_port_spec() {
  if [[ $1 =~ ^([0-9]+)-([0-9]+)$ ]]; then
    local low=${BASH_REMATCH[1]} high=${BASH_REMATCH[2]}   # is_port resets BASH_REMATCH
    is_port "$low" && is_port "$high" && [ "$low" -lt "$high" ]
  else
    is_port "$1"
  fi
}

# Whether port $1 lies in spec $2.
port_in_spec() {
  if [[ $2 =~ ^([0-9]+)-([0-9]+)$ ]]; then
    [ "$1" -ge "${BASH_REMATCH[1]}" ] && [ "$1" -le "${BASH_REMATCH[2]}" ]
  else
    [ "$1" = "$2" ]
  fi
}

validate_settings() {
  [[ $ADMIN_USER =~ ^[a-z_][a-z0-9_-]{0,31}$ ]] || die "ADMIN_USER '$ADMIN_USER' is not a valid user name"
  [ "$ADMIN_USER" != root ] || die "ADMIN_USER must not be root"
  is_port "$WG_PORT" || die "WG_PORT '$WG_PORT' is not a port"
  local ip
  [ "$WG_SERVER_IP" != "$WG_CLIENT_IP" ] || die "WG_SERVER_IP and WG_CLIENT_IP must differ"
  [[ $WG_PREFIX =~ ^[0-9]+$ ]] && [ "$WG_PREFIX" -ge 8 ] && [ "$WG_PREFIX" -le 30 ] || die "WG_PREFIX '$WG_PREFIX' must be 8..30"
  for ip in "$WG_SERVER_IP" "$WG_CLIENT_IP"; do
    [[ $ip =~ ^((25[0-5]|2[0-4][0-9]|1?[0-9]?[0-9])\.){3}(25[0-5]|2[0-4][0-9]|1?[0-9]?[0-9])$ ]] || die "'$ip' is not an IPv4 address"
  done
  local mask server client
  mask=$(( (0xFFFFFFFF << (32 - WG_PREFIX)) & 0xFFFFFFFF ))
  server=$(ip_to_int "$WG_SERVER_IP") client=$(ip_to_int "$WG_CLIENT_IP")
  [ $(( server & mask )) = $(( client & mask )) ] \
    || die "WG_SERVER_IP $WG_SERVER_IP and WG_CLIENT_IP $WG_CLIENT_IP are not in the same /$WG_PREFIX network (set both, or WG_NET)"
  for ip in "$server" "$client"; do
    [ $(( ip & ~mask & 0xFFFFFFFF )) != 0 ] && [ $(( ip | ~mask & 0xFFFFFFFF )) != $(( ip )) ] \
      || die "$(int_to_ip "$ip") is the network or broadcast address of its /$WG_PREFIX"
  done
  [[ $WG_CLIENT_NAME =~ ^[A-Za-z0-9_-]{1,32}$ ]] || die "WG_CLIENT_NAME '$WG_CLIENT_NAME' may only use letters, digits, - and _"
  if [ -n "$WG_CLIENT_PUBLIC_KEY" ]; then
    [[ $WG_CLIENT_PUBLIC_KEY =~ ^[A-Za-z0-9+/]{42}[AEIMQUYcgkosw048]=$ ]] || die "WG_CLIENT_PUBLIC_KEY is not a WireGuard public key"
  fi
  is_port "$HTTPS_PORT" || die "HTTPS_PORT '$HTTPS_PORT' is not a port"
  local name
  [ -z "$HTTP_PORT" ] || is_port "$HTTP_PORT" || die "HTTP_PORT '$HTTP_PORT' is not a port"
  local spec
  for spec in $EXTRA_TCP_PORTS $EXTRA_UDP_PORTS; do
    is_port_spec "$spec" || die "EXTRA_TCP_PORTS/EXTRA_UDP_PORTS: '$spec' is not a port or range"
  done
  case $SSH_LOCKDOWN in auto|force|no) ;; *) die "SSH_LOCKDOWN must be auto, force or no" ;; esac
  [[ $ROLLBACK_SECONDS =~ ^[0-9]+$ ]] || die "ROLLBACK_SECONDS must be a number"
  [[ $WG_WAIT =~ ^[0-9]+$ ]] || die "WG_WAIT must be a number"
  [[ $AUTO_REBOOT_TIME =~ ^[0-2][0-9]:[0-5][0-9]$ ]] || die "AUTO_REBOOT_TIME must look like 04:30"
  local flag
  case $CO_LOCATED in auto|yes|no) ;; *) die "CO_LOCATED must be auto, yes or no" ;; esac
  for flag in SUDO_NOPASSWD AUTO_REBOOT INSTALL_DOCKER; do
    case ${!flag} in yes|no) ;; *) die "$flag must be yes or no" ;; esac
  done
}

# PUBLIC_TCP / PUBLIC_UDP: "port|label" lines, the firewall and the summary
# use them. Refuses ports that must stay closed.
compute_ports() {
  PUBLIC_TCP="$HTTPS_PORT|HTTPS: Caddy in front of the server"
  [ -z "$HTTP_PORT" ] || PUBLIC_TCP+=$'\n'"$HTTP_PORT|HTTP: redirect to HTTPS"
  local spec
  for spec in $EXTRA_TCP_PORTS; do PUBLIC_TCP+=$'\n'"$spec|EXTRA_TCP_PORTS"; done

  PUBLIC_UDP="$WG_PORT|WireGuard"
  for spec in $EXTRA_UDP_PORTS; do PUBLIC_UDP+=$'\n'"$spec|EXTRA_UDP_PORTS"; done

  # 22 belongs to the tunnel; $SERVICE_PORT (the server) sits behind Caddy on the
  # loopback interface.
  local closed
  while IFS='|' read -r spec _; do
    for closed in 22 "$SERVICE_PORT"; do
      port_in_spec "$closed" "$spec" && die "TCP $spec would open $closed, which must stay closed (22: tunnel only; $SERVICE_PORT: behind Caddy)"
    done
  done <<< "$PUBLIC_TCP"
  # No port twice within one protocol.
  check_overlap "TCP" "$PUBLIC_TCP"
  check_overlap "UDP" "$PUBLIC_UDP"
}

check_overlap() {
  local proto=$1 list=$2 a b la lb
  local -a specs=()
  while IFS='|' read -r a _; do specs+=("$a"); done <<< "$list"
  local i j
  for ((i = 0; i < ${#specs[@]}; i++)); do
    for ((j = i + 1; j < ${#specs[@]}; j++)); do
      a=${specs[i]} b=${specs[j]}
      la=${a%-*} lb=${b%-*}
      if port_in_spec "$la" "$b" || port_in_spec "$lb" "$a"; then
        die "$proto $a and $b overlap; give each service its own port"
      fi
    done
  done
}

# "443, 7881" from PUBLIC_TCP/PUBLIC_UDP.
port_list() {
  local spec out=""
  while IFS='|' read -r spec _; do out="$out${out:+, }$spec"; done <<< "$1"
  printf '%s' "$out"
}

save_settings() {
  install -d -m 700 "$STATE_DIR"
  local tmp key
  tmp=$(mktemp "$STATE_DIR/.env.XXXXXX")
  for key in $SAVED_VARS; do printf '%s=%s\n' "$key" "${!key}" >> "$tmp"; done
  mv "$tmp" "$STATE_FILE"
}

# --- helpers ------------------------------------------------------------------

# Writes stdin to $1 if the content differs. Returns 0 if it changed.
write_if_changed() {
  local target=$1 mode=${2:-600} tmp
  tmp=$(mktemp)
  cat > "$tmp"
  if [ -f "$target" ] && cmp -s "$tmp" "$target"; then
    rm -f "$tmp"
    return 1
  fi
  install -D -m "$mode" "$tmp" "$target"
  rm -f "$tmp"
  return 0
}

ssh_service() {
  if systemctl list-unit-files ssh.service >/dev/null 2>&1 && systemctl cat ssh.service >/dev/null 2>&1; then
    echo ssh
  else
    echo sshd
  fi
}

sshd_bin() { command -v sshd || echo /usr/sbin/sshd; }

check_sshd_config() {
  install -d -m 755 /run/sshd
  "$(sshd_bin)" -t
}

client_has_ssh_session() {
  ss -tnH state established "( sport = :22 )" 2>/dev/null | grep -Eq "[[:space:]]${WG_CLIENT_IP//./\\.}:[0-9]+([[:space:]]|$)"
}

# --- changing the tunnel addresses ---------------------------------------------
# While SSH is on the tunnel, new addresses do not replace the old ones at once:
# both stay on wg0 (and sshd listens on both) until `confirm` from a login over
# the new address. RENUMBER_FROM_* hold the old ones meanwhile.

load_renumber() {
  RENUMBER_FROM_SERVER="" RENUMBER_FROM_CLIENT="" RENUMBER_FROM_PREFIX=""
  [ -f "$RENUMBER_FILE" ] || return 0
  local line key value
  while IFS= read -r line; do
    key=${line%%=*} value=${line#*=}
    case $key in
      RENUMBER_FROM_SERVER|RENUMBER_FROM_CLIENT|RENUMBER_FROM_PREFIX) printf -v "$key" '%s' "$value" ;;
    esac
  done < "$RENUMBER_FILE"
}

renumbering() { [ -n "$RENUMBER_FROM_SERVER" ]; }

plan_renumber() {
  if ! renumbering && [ -f "$LOCK_FLAG" ] && [ -n "$PREV_WG_SERVER_IP" ] \
    && { [ "$PREV_WG_SERVER_IP" != "$WG_SERVER_IP" ] || [ "$PREV_WG_CLIENT_IP" != "$WG_CLIENT_IP" ]; }; then
    RENUMBER_FROM_SERVER=$PREV_WG_SERVER_IP
    RENUMBER_FROM_CLIENT=$PREV_WG_CLIENT_IP
    RENUMBER_FROM_PREFIX=${PREV_WG_PREFIX:-$WG_PREFIX}
  fi
  if renumbering && [ "$RENUMBER_FROM_SERVER" = "$WG_SERVER_IP" ] && [ "$RENUMBER_FROM_CLIENT" = "$WG_CLIENT_IP" ]; then
    end_renumber   # back to the old addresses: nothing to change over
  fi
  if renumbering; then
    install -d -m 700 "$STATE_DIR"
    printf 'RENUMBER_FROM_SERVER=%s\nRENUMBER_FROM_CLIENT=%s\nRENUMBER_FROM_PREFIX=%s\n' \
      "$RENUMBER_FROM_SERVER" "$RENUMBER_FROM_CLIENT" "$RENUMBER_FROM_PREFIX" \
      | write_if_changed "$RENUMBER_FILE" 600 || true
  fi
}

end_renumber() {
  RENUMBER_FROM_SERVER="" RENUMBER_FROM_CLIENT="" RENUMBER_FROM_PREFIX=""
  rm -f "$RENUMBER_FILE"
}

# Addresses on wg0 and peer AllowedIPs, comma-separated: the current ones and,
# while renumbering, the old ones.
wg_server_addresses() {
  local list="$WG_SERVER_IP/$WG_PREFIX"
  if renumbering && [ "$RENUMBER_FROM_SERVER" != "$WG_SERVER_IP" ]; then
    list="$list, $RENUMBER_FROM_SERVER/$RENUMBER_FROM_PREFIX"
  fi
  echo "$list"
}

wg_client_allowed_ips() {
  local list="$WG_CLIENT_IP/32"
  if renumbering && [ "$RENUMBER_FROM_CLIENT" != "$WG_CLIENT_IP" ]; then
    list="$list, $RENUMBER_FROM_CLIENT/32"
  fi
  echo "$list"
}

sshd_listen_config() {
  printf '# Written by serversetup.sh. SSH only over WireGuard.\nListenAddress %s\n' "$WG_SERVER_IP"
  if renumbering && [ "$RENUMBER_FROM_SERVER" != "$WG_SERVER_IP" ]; then
    printf '# Old address, until serversetup.sh confirm\nListenAddress %s\n' "$RENUMBER_FROM_SERVER"
  fi
}

# Puts exactly the wanted IPv4 addresses on wg0 (adds first, then removes).
sync_wg_addresses() {
  local wanted=" " addr
  for addr in $(wg_server_addresses | tr ',' ' '); do
    wanted="$wanted$addr "
    ip -4 address replace "$addr" dev "$WG_IF"
  done
  for addr in $(ip -4 -o address show dev "$WG_IF" 2>/dev/null | awk '{print $4}'); do
    [[ $wanted == *" $addr "* ]] && continue
    ip -4 address del "$addr" dev "$WG_IF" && info "removed old address $addr from $WG_IF"
  done
}

# --- steps --------------------------------------------------------------------

check_system() {
  [ "$(id -u)" = 0 ] || die "Run as root (sudo $0)"
  [ -r /etc/os-release ] || die "/etc/os-release missing"
  # shellcheck disable=SC1091
  . /etc/os-release
  case ${ID:-} in
    debian|ubuntu) ;;
    *) die "Only Debian and Ubuntu are supported (found ${ID:-unknown})" ;;
  esac
  OS_ID=$ID
  OS_CODENAME=${VERSION_CODENAME:-}
  command -v systemctl >/dev/null 2>&1 || die "systemd is required"
}

install_packages() {
  say "Packages"
  export DEBIAN_FRONTEND=noninteractive NEEDRESTART_MODE=a
  apt-get update -q
  apt-get install -y -q --no-install-recommends \
    wireguard-tools nftables openssh-server sudo unattended-upgrades \
    iproute2 ca-certificates curl gnupg qrencode >/dev/null
  info "wireguard-tools, nftables, openssh-server, sudo, unattended-upgrades"
}

setup_admin_user() {
  say "Admin user '$ADMIN_USER'"
  if ! id "$ADMIN_USER" >/dev/null 2>&1; then
    useradd --create-home --shell /bin/bash "$ADMIN_USER"
    info "created"
  fi
  usermod -aG sudo "$ADMIN_USER"

  local home group keys
  home=$(getent passwd "$ADMIN_USER" | cut -d: -f6)
  group=$(id -gn "$ADMIN_USER")
  install -d -m 700 -o "$ADMIN_USER" -g "$group" "$home/.ssh"
  keys=$home/.ssh/authorized_keys
  [ -f "$keys" ] || install -m 600 -o "$ADMIN_USER" -g "$group" /dev/null "$keys"

  # Keys: ADMIN_SSH_KEY, else the ones Hetzner put into root's file.
  local source line added=0
  if [ -n "${ADMIN_SSH_KEY:-}" ]; then
    source=$(printf '%s\n' "$ADMIN_SSH_KEY")
  elif [ -s /root/.ssh/authorized_keys ]; then
    source=$(cat /root/.ssh/authorized_keys)
  else
    source=""
  fi
  while IFS= read -r line; do
    case $line in ''|'#'*) continue ;; esac
    if ! printf '%s\n' "$line" | ssh-keygen -l -f - >/dev/null 2>&1; then
      warn "skipping a line that is not an SSH public key: ${line:0:40}…"
      continue
    fi
    if ! grep -qxF -- "$line" "$keys"; then
      printf '%s\n' "$line" >> "$keys"
      added=$((added + 1))
    fi
  done <<< "$source"
  chown "$ADMIN_USER:$group" "$keys"
  chmod 600 "$keys"
  ssh-keygen -l -f "$keys" >/dev/null 2>&1 \
    || die "No SSH key for $ADMIN_USER. Register a key at Hetzner or set ADMIN_SSH_KEY; nothing was changed in SSH."
  info "SSH keys: $(grep -c '^[^#]' "$keys") ($added new)"

  # A password for the Hetzner web console (and sudo). SSH never accepts it.
  NEW_PASSWORD=""
  if [ -n "${ADMIN_PASSWORD:-}" ]; then
    printf '%s:%s\n' "$ADMIN_USER" "$ADMIN_PASSWORD" | chpasswd
    info "password set from ADMIN_PASSWORD"
  elif [ "$(passwd -S "$ADMIN_USER" | awk '{print $2}')" != P ]; then
    NEW_PASSWORD=$(head -c 18 /dev/urandom | base64 | tr '+/' '-_')
    printf '%s:%s\n' "$ADMIN_USER" "$NEW_PASSWORD" | chpasswd
    info "password generated (shown at the end, once)"
  fi

  local sudoers=/etc/sudoers.d/90-$PREFIX-admin
  if [ "$SUDO_NOPASSWD" = yes ]; then
    printf '%s ALL=(ALL:ALL) NOPASSWD: ALL\n' "$ADMIN_USER" | write_if_changed "$sudoers" 440 || true
    visudo -cf "$sudoers" >/dev/null || { rm -f "$sudoers"; die "sudoers check failed"; }
  else
    rm -f "$sudoers"
  fi
}

detect_endpoint() {
  if [ -z "$WG_ENDPOINT" ]; then
    WG_ENDPOINT=$(ip -4 route get 1.1.1.1 2>/dev/null | awk '{for (i = 1; i < NF; i++) if ($i == "src") {print $(i + 1); exit}}')
    [ -n "$WG_ENDPOINT" ] || die "Could not detect the public IPv4 address; set WG_ENDPOINT"
    case $WG_ENDPOINT in
      10.*|192.168.*|172.1[6-9].*|172.2[0-9].*|172.3[01].*)
        warn "detected address $WG_ENDPOINT is private; set WG_ENDPOINT to the server's public address" ;;
    esac
  fi
}

setup_wireguard() {
  say "WireGuard ($WG_IF, $WG_SERVER_IP/$WG_PREFIX, UDP $WG_PORT)"
  install -d -m 700 "$WG_DIR" "$WG_DIR/clients" "$STATE_DIR"
  touch "$WG_OURS"
  [ -s "$WG_DIR/$WG_IF.key" ] || wg genkey > "$WG_DIR/$WG_IF.key"
  chmod 600 "$WG_DIR/$WG_IF.key"
  SERVER_PUBLIC_KEY=$(wg pubkey < "$WG_DIR/$WG_IF.key")

  # The Mac's key pair: its public key from WG_CLIENT_PUBLIC_KEY, or one we
  # generated earlier, or a new one.
  local client_key=$WG_DIR/clients/$WG_CLIENT_NAME.key
  CLIENT_PRIVATE_KEY=""
  if [ -n "$WG_CLIENT_PUBLIC_KEY" ]; then
    CLIENT_PUBLIC_KEY=$WG_CLIENT_PUBLIC_KEY
    if [ -f "$client_key" ] && [ "$(wg pubkey < "$client_key")" != "$CLIENT_PUBLIC_KEY" ]; then
      rm -f "$client_key"   # the Mac brings its own key now
    fi
  else
    [ -s "$client_key" ] || wg genkey > "$client_key"
    chmod 600 "$client_key"
    CLIENT_PRIVATE_KEY=$(cat "$client_key")
    CLIENT_PUBLIC_KEY=$(wg pubkey < "$client_key")
  fi

  local changed=no
  {
    printf '# Written by serversetup.sh; changes are overwritten.\n'
    printf '[Interface]\nAddress = %s\nListenPort = %s\nPrivateKey = %s\n\n' \
      "$(wg_server_addresses)" "$WG_PORT" "$(cat "$WG_DIR/$WG_IF.key")"
    printf '[Peer]\n# %s\nPublicKey = %s\nAllowedIPs = %s\n' \
      "$WG_CLIENT_NAME" "$CLIENT_PUBLIC_KEY" "$(wg_client_allowed_ips)"
  } | write_if_changed "$WG_DIR/$WG_IF.conf" 600 && changed=yes

  systemctl enable "wg-quick@$WG_IF" >/dev/null 2>&1
  if systemctl is-active --quiet "wg-quick@$WG_IF"; then
    if [ $changed = yes ]; then
      # Keep the tunnel up (you may be connected through it right now).
      wg syncconf "$WG_IF" <(wg-quick strip "$WG_IF")
      info "configuration reloaded"
    fi
    sync_wg_addresses
  else
    systemctl start "wg-quick@$WG_IF" \
      || die "wg-quick@$WG_IF did not start (journalctl -u wg-quick@$WG_IF). Does the kernel have WireGuard?"
  fi
  info "server public key: $SERVER_PUBLIC_KEY"
  write_client_config
}

write_client_config() {
  detect_endpoint
  local conf=$WG_DIR/clients/$WG_CLIENT_NAME.conf private
  if [ -n "$CLIENT_PRIVATE_KEY" ]; then
    private=$CLIENT_PRIVATE_KEY
  else
    private="<the private key the WireGuard app generated on the Mac>"
  fi
  {
    printf '[Interface]\n# %s -> %s %s\n' "$WG_CLIENT_NAME" "$PRODUCT" "$WG_ENDPOINT"
    printf 'PrivateKey = %s\nAddress = %s/32\n\n' "$private" "$WG_CLIENT_IP"
    printf '[Peer]\nPublicKey = %s\nEndpoint = %s:%s\n' "$SERVER_PUBLIC_KEY" "$WG_ENDPOINT" "$WG_PORT"
    printf '# Only the server goes through the tunnel, nothing else.\n'
    printf 'AllowedIPs = %s/32\nPersistentKeepalive = 25\n' "$WG_SERVER_IP"
  } | write_if_changed "$conf" 600 || true
}

print_client_config() {
  local conf=$WG_DIR/clients/$WG_CLIENT_NAME.conf
  [ -f "$conf" ] || die "No client config yet; run serversetup.sh first"
  say "WireGuard config for '$WG_CLIENT_NAME' (also in $conf)"
  echo "-----8<-----"
  cat "$conf"
  echo "----->8-----"
  if [ -z "$WG_CLIENT_PUBLIC_KEY" ]; then
    info "Mac: WireGuard app (App Store) > Import Tunnel(s) from File, or Add Empty"
    info "Tunnel and paste this. The private key was generated here; to keep it off"
    info "the server, run again with WG_CLIENT_PUBLIC_KEY=<the Mac's public key>."
    if command -v qrencode >/dev/null 2>&1 && interactive; then
      info "QR code (WireGuard app on a phone):"
      qrencode -t ansiutf8 < "$conf"
    fi
  else
    info "Mac: in the WireGuard tunnel whose public key you gave, set the [Interface]"
    info "Address and the [Peer] section exactly as above."
  fi
  if renumbering; then
    printf '\n\033[1;33m  The tunnel addresses changed (%s -> %s, Mac %s -> %s).\033[0m\n' \
      "$RENUMBER_FROM_SERVER" "$WG_SERVER_IP" "$RENUMBER_FROM_CLIENT" "$WG_CLIENT_IP"
    info "Edit the existing tunnel on the Mac: Address = $WG_CLIENT_IP/32 and"
    info "AllowedIPs = $WG_SERVER_IP/32 (keys and endpoint stay). The old addresses"
    info "keep working until you confirm."
  fi
}

# nft rules for one protocol from a "spec|label" list.
nft_port_rules() {
  local proto=$1 list=$2 spec label
  while IFS='|' read -r spec label; do
    [ -n "$spec" ] || continue
    printf '    %s dport %s accept comment "%s"\n' "$proto" "$spec" "$label"
  done <<< "$list"
}

firewall_rules() {
  local public_ssh=$1
  cat <<EOF
# Written by serversetup.sh; changes are overwritten. Loaded by
# $FIREWALL_UNIT.service. Only the input hook: Docker's own tables and the
# ports Docker publishes (forwarded, not input) are left alone, so the Hetzner
# Cloud Firewall is the outer barrier for those. Caddy uses network_mode:
# host, so its ports go through this table.
table inet $NFT_TABLE
delete table inet $NFT_TABLE
table inet $NFT_TABLE {
  chain input {
    type filter hook input priority filter; policy drop;
    ct state established,related accept
    ct state invalid drop
    iifname "lo" accept
    meta l4proto icmp accept
    meta l4proto ipv6-icmp accept
    udp sport 67 udp dport 68 accept comment "DHCPv4 client"
    udp sport 547 udp dport 546 accept comment "DHCPv6 client"
EOF
  nft_port_rules udp "$PUBLIC_UDP"
  nft_port_rules tcp "$PUBLIC_TCP"
  printf '    iifname "%s" tcp dport 22 accept comment "SSH over the tunnel"\n' "$WG_IF"
  [ "$public_ssh" = no ] || printf '    tcp dport 22 accept comment "SSH, until it moves to the tunnel"\n'
  printf '  }\n}\n'
}

apply_firewall() {
  local public_ssh=yes
  [ -f "$LOCK_FLAG" ] && public_ssh=no
  install -d -m 700 "$STATE_DIR"
  firewall_rules "$public_ssh" | write_if_changed "$FIREWALL_FILE" 600 || true
  nft -c -f "$FIREWALL_FILE" || die "nftables rejected $FIREWALL_FILE"

  write_if_changed "/etc/systemd/system/$FIREWALL_UNIT.service" 644 <<EOF || true
[Unit]
Description=$PRODUCT host firewall (nftables table $NFT_TABLE)
DefaultDependencies=no
Wants=network-pre.target
Before=network-pre.target shutdown.target
After=local-fs.target nftables.service
Conflicts=shutdown.target

[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=$(command -v nft) -f $FIREWALL_FILE
ExecReload=$(command -v nft) -f $FIREWALL_FILE
ExecStop=$(command -v nft) delete table inet $NFT_TABLE

[Install]
WantedBy=sysinit.target
EOF
  systemctl daemon-reload
  systemctl enable "$FIREWALL_UNIT.service" >/dev/null 2>&1
  nft -f "$FIREWALL_FILE"
  systemctl start "$FIREWALL_UNIT.service"
  if command -v ufw >/dev/null 2>&1 && ufw status 2>/dev/null | grep -q 'Status: active'; then
    warn "ufw is active as well; its rules apply in addition (consider 'ufw disable')"
  fi
}

firewall_step() {
  say "Firewall (nftables table inet $NFT_TABLE)"
  apply_firewall
  info "inbound TCP: $(port_list "$PUBLIC_TCP")"
  info "inbound UDP: $(port_list "$PUBLIC_UDP")"
  if [ -f "$LOCK_FLAG" ]; then
    info "SSH only on $WG_IF; ICMP"
  else
    info "SSH 22/tcp on all addresses until it moves to the tunnel; ICMP"
  fi
}

ssh_systemd_setup() {
  # Ubuntu 22.10+ starts sshd through ssh.socket, which ignores ListenAddress.
  if systemctl is-enabled --quiet ssh.socket 2>/dev/null || systemctl is-active --quiet ssh.socket 2>/dev/null; then
    systemctl disable --now ssh.socket >/dev/null 2>&1 || true
    systemctl enable ssh.service >/dev/null 2>&1
    systemctl start ssh.service
    info "switched from ssh.socket to ssh.service"
  fi
  local svc
  svc=$(ssh_service)
  # sshd binds the tunnel address, so it starts after the tunnel and keeps
  # trying if that failed.
  if write_if_changed "/etc/systemd/system/$svc.service.d/$PREFIX-wireguard.conf" 644 <<EOF
[Unit]
Wants=wg-quick@$WG_IF.service
After=wg-quick@$WG_IF.service
StartLimitIntervalSec=0

[Service]
Restart=always
RestartSec=5
RestartPreventExitStatus=
EOF
  then
    systemctl daemon-reload
  fi
}

harden_ssh() {
  say "SSH: keys only, no root login, only $ADMIN_USER"
  grep -Eqi '^[[:space:]]*Include[[:space:]]+/etc/ssh/sshd_config\.d/\*\.conf' /etc/ssh/sshd_config \
    || die "/etc/ssh/sshd_config does not include sshd_config.d/*.conf"
  ssh_systemd_setup

  local backup="" changed=no
  [ -f "$SSHD_HARDENING" ] && backup=$(cat "$SSHD_HARDENING")
  write_if_changed "$SSHD_HARDENING" 644 <<EOF && changed=yes
# Written by serversetup.sh; changes are overwritten. Loaded before the other
# files in sshd_config.d, and the first value wins.
PermitRootLogin no
PubkeyAuthentication yes
AuthenticationMethods publickey
PasswordAuthentication no
KbdInteractiveAuthentication no
PermitEmptyPasswords no
AllowUsers $ADMIN_USER
MaxAuthTries 3
LoginGraceTime 30
X11Forwarding no
AllowAgentForwarding no
# -L for the server on the loopback interface (ssh -L $SERVICE_PORT:127.0.0.1:$SERVICE_PORT)
AllowTcpForwarding local
PermitTunnel no
ClientAliveInterval 300
ClientAliveCountMax 2
EOF
  if ! check_sshd_config; then
    if [ -n "$backup" ]; then printf '%s\n' "$backup" > "$SSHD_HARDENING"; else rm -f "$SSHD_HARDENING"; fi
    die "sshd rejected the configuration; restored the previous state"
  fi
  local effective
  effective=$("$(sshd_bin)" -T -C "user=$ADMIN_USER,host=check,addr=$WG_CLIENT_IP" 2>/dev/null)
  grep -qx 'permitrootlogin no' <<< "$effective" || die "another sshd setting overrides PermitRootLogin"
  grep -qx 'passwordauthentication no' <<< "$effective" || die "another sshd setting overrides PasswordAuthentication"
  if [ $changed = yes ]; then
    systemctl reload "$(ssh_service)" 2>/dev/null || systemctl restart "$(ssh_service)"
    info "applied (open sessions stay open)"
  fi
}

setup_unattended_upgrades() {
  say "Automatic updates"
  write_if_changed /etc/apt/apt.conf.d/20auto-upgrades 644 <<'EOF' || true
APT::Periodic::Update-Package-Lists "1";
APT::Periodic::Unattended-Upgrade "1";
APT::Periodic::AutocleanInterval "7";
EOF
  local reboot=false
  [ "$AUTO_REBOOT" = yes ] && reboot=true
  write_if_changed "/etc/apt/apt.conf.d/52$PREFIX-unattended-upgrades" 644 <<EOF || true
// Written by serversetup.sh; changes are overwritten.
// Docker updates too (the containers restart with "restart: unless-stopped").
Unattended-Upgrade::Origins-Pattern { "origin=Docker,label=Docker CE"; };
Unattended-Upgrade::Remove-Unused-Kernel-Packages "true";
Unattended-Upgrade::Automatic-Reboot "$reboot";
Unattended-Upgrade::Automatic-Reboot-Time "$AUTO_REBOOT_TIME";
EOF
  systemctl enable --now apt-daily.timer apt-daily-upgrade.timer >/dev/null 2>&1 || true
  if [ "$AUTO_REBOOT" = yes ]; then
    info "security updates daily; reboot at $AUTO_REBOOT_TIME when an update needs it"
  else
    info "security updates daily; no automatic reboot"
  fi
}

install_docker() {
  [ "$INSTALL_DOCKER" = yes ] || return 0
  say "Docker"
  if command -v docker >/dev/null 2>&1 && docker compose version >/dev/null 2>&1; then
    info "already installed: $(docker --version)"
    return 0
  fi
  [ -n "$OS_CODENAME" ] || die "VERSION_CODENAME missing in /etc/os-release"
  install -d -m 755 /etc/apt/keyrings
  curl -fsSL "https://download.docker.com/linux/$OS_ID/gpg" -o /etc/apt/keyrings/docker.asc
  chmod 644 /etc/apt/keyrings/docker.asc
  printf 'deb [arch=%s signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/%s %s stable\n' \
    "$(dpkg --print-architecture)" "$OS_ID" "$OS_CODENAME" | write_if_changed /etc/apt/sources.list.d/docker.list 644 || true
  apt-get update -q
  apt-get install -y -q docker-ce docker-ce-cli containerd.io docker-compose-plugin docker-buildx-plugin >/dev/null
  systemctl enable --now docker >/dev/null 2>&1
  info "$(docker --version)"
}

install_self() {
  local self=${BASH_SOURCE[0]}
  if [ -f "$self" ] && ! [ "$self" -ef "$INSTALLED_SELF" ]; then
    install -m 755 "$self" "$INSTALLED_SELF"
  fi
  [ -x "$INSTALLED_SELF" ] || die "Save serversetup.sh to a file and run it from there (needed for confirm/rollback)"
}

# --- SSH onto the tunnel ------------------------------------------------------

wait_for_tunnel_login() {
  client_has_ssh_session && return 0
  [ "$WG_WAIT" -gt 0 ] || return 1
  say "Waiting for a login over the tunnel (up to $WG_WAIT seconds, Ctrl-C to stop)"
  info "1. Import the WireGuard config above on the Mac and activate the tunnel."
  info "2. In a second terminal: ssh $ADMIN_USER@$WG_SERVER_IP"
  info "SSH moves to the tunnel only once that login works."
  local waited=0
  while [ "$waited" -lt "$WG_WAIT" ]; do
    if client_has_ssh_session; then
      info "login from $WG_CLIENT_IP seen"
      return 0
    fi
    sleep 5
    waited=$((waited + 5))
  done
  return 1
}

arm_rollback() {
  systemctl stop "$ROLLBACK_UNIT.timer" "$ROLLBACK_UNIT.service" >/dev/null 2>&1 || true
  systemctl reset-failed "$ROLLBACK_UNIT.service" >/dev/null 2>&1 || true
  [ "$ROLLBACK_SECONDS" -gt 0 ] || return 0
  systemd-run --quiet --unit="$ROLLBACK_UNIT" --on-active="$ROLLBACK_SECONDS" --timer-property=AccuracySec=1s \
    --description="Put SSH back on all addresses unless confirmed" "$INSTALLED_SELF" rollback
}

move_ssh_to_tunnel() {
  local svc
  svc=$(ssh_service)
  if [ -f "$LOCK_FLAG" ] && [ -f "$SSHD_LISTEN" ]; then
    if [ "$(cat "$SSHD_LISTEN")" = "$(sshd_listen_config)" ]; then
      if renumbering; then
        say "SSH: on $WG_SERVER_IP and, until confirmed, on $RENUMBER_FROM_SERVER (already)"
        print_confirm_hint
      else
        say "SSH: only on $WG_SERVER_IP (already)"
      fi
      return 0
    fi
    # The tunnel addresses changed: fall through and listen on the new ones.
  else
    case $SSH_LOCKDOWN in
      no)
        say "SSH: stays on all addresses (SSH_LOCKDOWN=no)"
        return 0 ;;
      auto)
        if ! wait_for_tunnel_login; then
          say "SSH: stays on all addresses for now (keys only)"
          info "Log in over the tunnel (ssh $ADMIN_USER@$WG_SERVER_IP) and run"
          info "  sudo $INSTALLED_SELF"
          info "again; or SSH_LOCKDOWN=force to switch without that check."
          return 0
        fi ;;
    esac
  fi

  if renumbering; then
    say "SSH: on $WG_SERVER_IP, and on $RENUMBER_FROM_SERVER until confirmed"
  else
    say "SSH: only on $WG_SERVER_IP"
  fi
  ip -4 address show dev "$WG_IF" 2>/dev/null | grep -q "inet $WG_SERVER_IP/" \
    || die "$WG_IF has no address $WG_SERVER_IP; SSH not moved"
  arm_rollback
  local backup=""
  [ -f "$SSHD_LISTEN" ] && backup=$(cat "$SSHD_LISTEN")
  sshd_listen_config | write_if_changed "$SSHD_LISTEN" 644 || true
  if ! check_sshd_config; then
    if [ -n "$backup" ]; then printf '%s\n' "$backup" > "$SSHD_LISTEN"; else rm -f "$SSHD_LISTEN"; fi
    die "sshd rejected ListenAddress $WG_SERVER_IP; SSH not moved"
  fi
  systemctl restart "$svc"
  sleep 1
  if ! ss -tlnH "( sport = :22 )" | grep -Eq "[[:space:]]${WG_SERVER_IP//./\\.}:22[[:space:]]"; then
    if renumbering && [ -n "$backup" ]; then
      printf '%s\n' "$backup" > "$SSHD_LISTEN"
      systemctl restart "$svc"
      die "sshd does not listen on $WG_SERVER_IP:22; SSH stays on $RENUMBER_FROM_SERVER"
    fi
    rm -f "$SSHD_LISTEN"
    systemctl restart "$svc"
    die "sshd does not listen on $WG_SERVER_IP:22; SSH stays on all addresses"
  fi
  touch "$LOCK_FLAG"
  apply_firewall
  if renumbering; then
    info "sshd listens on $WG_SERVER_IP:22 and, until you confirm, on $RENUMBER_FROM_SERVER:22."
  else
    info "sshd listens on $WG_SERVER_IP:22 only; port 22 is closed on the public address."
  fi
  info "Open sessions stay open."
  print_confirm_hint
}

print_confirm_hint() {
  if renumbering; then
    printf '\n\033[1;33m  Change the Mac tunnel to %s (see above), then%s from a NEW connection:\033[0m\n' \
      "$WG_CLIENT_IP" "$([ "$ROLLBACK_SECONDS" -gt 0 ] && echo " within $ROLLBACK_SECONDS seconds")"
  elif [ "$ROLLBACK_SECONDS" -gt 0 ]; then
    printf '\n\033[1;33m  Within %s seconds, from a NEW connection over the tunnel:\033[0m\n' "$ROLLBACK_SECONDS"
  else
    return 0
  fi
  printf '\033[1;33m    ssh -t %s@%s sudo %s confirm\033[0m\n' "$ADMIN_USER" "$WG_SERVER_IP" "$INSTALLED_SELF"
  if [ "$ROLLBACK_SECONDS" -gt 0 ]; then
    info "Otherwise SSH opens on all addresses again (keys only) and the firewall lets 22 in."
  fi
}

cmd_confirm() {
  [ -f "$LOCK_FLAG" ] || die "SSH is not on the tunnel; nothing to confirm"
  if renumbering; then
    client_has_ssh_session \
      || die "No login from $WG_CLIENT_IP seen. Change the Mac tunnel, then run this over ssh $ADMIN_USER@$WG_SERVER_IP"
  fi
  systemctl stop "$ROLLBACK_UNIT.timer" >/dev/null 2>&1 || true
  systemctl reset-failed "$ROLLBACK_UNIT.service" >/dev/null 2>&1 || true
  if renumbering; then
    local old=$RENUMBER_FROM_SERVER
    end_renumber
    setup_wireguard >/dev/null
    sshd_listen_config | write_if_changed "$SSHD_LISTEN" 644 || true
    check_sshd_config || die "sshd -t failed for $SSHD_LISTEN"
    systemctl restart "$(ssh_service)"
    info "old tunnel address $old removed"
  fi
  say "Confirmed: SSH stays on $WG_SERVER_IP:22"
}

cmd_rollback() {
  systemctl stop "$ROLLBACK_UNIT.timer" >/dev/null 2>&1 || true
  rm -f "$SSHD_LISTEN" "$LOCK_FLAG"
  # A pending address change ends here; the next setup run drops the old
  # addresses from wg0.
  end_renumber
  check_sshd_config || warn "sshd -t failed after removing $SSHD_LISTEN"
  apply_firewall
  systemctl restart "$(ssh_service)"
  say "Rolled back: SSH listens on all addresses again (keys only, port 22 open)"
  info "Run serversetup.sh again to move it onto the tunnel."
}

# --- output -------------------------------------------------------------------

# "TCP 443 (HTTPS: …), TCP 7881 (…)" lines for the cloud firewall hint.
cloud_rules() {
  local proto=$1 list=$2 spec label
  while IFS='|' read -r spec label; do
    printf '              %s %-12s %s\n' "$proto" "$spec" "$label"
  done <<< "$list"
}

print_summary() {
  say "Done"
  info "Admin user:     $ADMIN_USER (sudo; SSH key only)"
  if [ -n "$NEW_PASSWORD" ]; then
    printf '  Password:       \033[1m%s\033[0m\n' "$NEW_PASSWORD"
    info "                (for the Hetzner web console and sudo; shown only now, store it)"
  fi
  if [ -f "$LOCK_FLAG" ]; then
    info "SSH:            ssh $ADMIN_USER@$WG_SERVER_IP (tunnel only)"
  else
    info "SSH:            ssh $ADMIN_USER@$WG_ENDPOINT (moves to $WG_SERVER_IP later)"
  fi
  info "Server port:    ssh -L $SERVICE_PORT:127.0.0.1:$SERVICE_PORT $ADMIN_USER@$WG_SERVER_IP (never public)"
  info "Locked out?     Hetzner Cloud Console > server > Console, log in as $ADMIN_USER,"
  info "                then: sudo $INSTALLED_SELF rollback"
  cat <<EOF

  Hetzner Cloud Firewall (Console > Firewalls), applied to this server:
    Inbound:
$(cloud_rules TCP "$PUBLIC_TCP")
$(cloud_rules UDP "$PUBLIC_UDP")
              ICMP
              nothing else: no 22, no $SERVICE_PORT (the server)
    Outbound: leave open (Let's Encrypt, other MindooDB servers it syncs with).
  Docker publishes container ports past this host's firewall; the cloud
  firewall is what keeps them closed. Caddy uses network_mode: host and is
  filtered by both.

  Next: ./install.sh (as root, in a checkout of this repository).
EOF
}

# --- next to a gateway ----------------------------------------------------------
# A Mindoo gateway's serversetup.sh on this host (MindooMail:
# /etc/mindoomail-serversetup, media: /etc/mindoo-media-serversetup, …), or a
# WireGuard interface this script did not create. Its tunnel, SSH, admin user,
# firewall table and update settings stay as they are: a second table with
# policy drop would block that gateway's ports, a second sshd ListenAddress or
# rollback timer would fight with its own.

WG_OURS=$STATE_DIR/wg-ours
OTHER_SETUP_DIR=""
COLOC=no
COLOC_WHY=""
FIREWALL_MISSING=""

decide_colocated() {
  COLOC=no COLOC_WHY="" OTHER_SETUP_DIR=""
  local dir
  for dir in /etc/*-serversetup; do
    [ -d "$dir" ] && [ "$dir" != "$STATE_DIR" ] && [ -f "$dir/serversetup.env" ] || continue
    OTHER_SETUP_DIR=$dir
    break
  done
  case $CO_LOCATED in
    no) return 0 ;;
    yes) COLOC=yes COLOC_WHY="CO_LOCATED=yes" ;;
  esac
  if [ -f "$WG_OURS" ] && [ "$CO_LOCATED" != yes ]; then return 0; fi
  if [ -n "$OTHER_SETUP_DIR" ]; then
    COLOC=yes COLOC_WHY="$OTHER_SETUP_DIR"
  elif ip link show "$WG_IF" >/dev/null 2>&1 || [ -f "$WG_DIR/$WG_IF.conf" ]; then
    COLOC=yes COLOC_WHY="$WG_IF exists and was not set up by this script"
  fi
  return 0
}

# The tunnel network must not collide with an address this host already has.
check_wg_net_free() {
  local mask net dev addr a
  mask=$(( (0xFFFFFFFF << (32 - WG_PREFIX)) & 0xFFFFFFFF ))
  net=$(( $(ip_to_int "$WG_SERVER_IP") & mask ))
  while read -r dev addr; do
    [ -n "$addr" ] && [ "$dev" != "$WG_IF" ] || continue
    a=$(ip_to_int "${addr%/*}")
    [ $(( a & mask )) != "$net" ] || die "WG_NET $(int_to_ip "$net")/$WG_PREFIX overlaps $addr on $dev; choose another WG_NET (MindooMail uses 10.8.0.0/24, media 10.9.0.0/24, events 10.10.0.0/24)"
  done < <(ip -4 -o address show 2>/dev/null | awk '{print $2, $4}')
}

# Whether the input firewall lets the public TCP ports in; tells what is missing.
check_host_firewall() {
  say "Host firewall (left as it is)"
  local ruleset spec missing=()
  ruleset=$(nft list ruleset 2>/dev/null || true)
  FIREWALL_MISSING=""
  if ! grep -Eq 'hook input .*policy drop' <<< "$ruleset"; then
    info "no input chain with policy drop: nothing here blocks TCP $(port_list "$PUBLIC_TCP")"
    info "(the Hetzner Cloud Firewall still applies: let TCP $(port_list "$PUBLIC_TCP") in there)"
    return 0
  fi
  while IFS='|' read -r spec _; do
    grep -Eq "tcp dport ($spec|\{[^}]*[ ,{]$spec[ ,}][^}]*\}) accept" <<< "$ruleset" || missing+=("$spec")
  done <<< "$PUBLIC_TCP"
  FIREWALL_MISSING="${missing[*]:-}"
  if [ -z "$FIREWALL_MISSING" ]; then
    info "inbound TCP $(port_list "$PUBLIC_TCP"): open"
    return 0
  fi
  warn "the host firewall does not let in TCP $FIREWALL_MISSING; Caddy cannot be reached there"
  if [ -n "$OTHER_SETUP_DIR" ]; then
    local other_extra other_bin
    other_extra=$(sed -n 's/^EXTRA_TCP_PORTS=//p' "$OTHER_SETUP_DIR/serversetup.env" | head -1)
    other_bin=/usr/local/sbin/$(basename "$OTHER_SETUP_DIR")
    info "Open them with that gateway's own script (it keeps its other settings):"
    # shellcheck disable=SC2086
    printf '\033[1m    sudo EXTRA_TCP_PORTS="%s" %s\033[0m\n' \
      "$(printf '%s\n' $other_extra $FIREWALL_MISSING | awk '!seen[$0]++' | xargs)" "$other_bin"
  else
    info "Add accept rules for TCP $FIREWALL_MISSING to the firewall that has the drop policy."
  fi
}

cmd_setup_colocated() {
  say "Next to a gateway ($COLOC_WHY)"
  info "The tunnel ($WG_IF), SSH, the admin user, the firewall table and the update"
  info "settings stay as they are; SSH to this host keeps going over the existing tunnel."
  install_self
  check_host_firewall
  install_docker
  check_published_ports
  save_settings
  say "Done"
  local tunnel
  tunnel=$(ip -4 -o address show dev "$WG_IF" 2>/dev/null | awk '{print $4}' | head -1 || true)
  info "Tunnel:         ${tunnel:-$WG_IF not up} (the existing one; nothing new for the Mac)"
  if [ -n "$FIREWALL_MISSING" ]; then
    info "Public TCP:     $(port_list "$PUBLIC_TCP") for Caddy (not all open yet, see above)"
  else
    info "Public TCP:     $(port_list "$PUBLIC_TCP") for Caddy"
  fi
  info "Port 443:       if another service holds it, install.sh explains the two ways"
  info "                (BIND_ADDRESS: a second IP; or behind the gateway's own front)"
  info "Next:           ./install.sh (as root, in a checkout of this repository)"
}

# Ports Docker publishes are forwarded, not input: the host firewall does not
# see them.
check_published_ports() {
  command -v docker >/dev/null 2>&1 || return 0
  local open
  open=$(docker ps --format '{{.Names}}: {{.Ports}}' 2>/dev/null | grep -E '(0\.0\.0\.0|\[::\]|:::)[^,]*->' || true)
  [ -n "$open" ] || return 0
  warn "Docker publishes these ports on all addresses, past the host firewall:"
  sed 's/^/    /' <<< "$open" >&2
  info "Only the Hetzner Cloud Firewall can close them, or bind them to 127.0.0.1"
  info "(a server from docker-setup.sh: ADOPT=yes ./install.sh puts it behind Caddy)."
}

cmd_status() {
  if [ "$COLOC" = yes ]; then
    say "Next to a gateway ($COLOC_WHY)"
    wg show "$WG_IF" 2>/dev/null | sed 's/^/  /' || info "$WG_IF is down"
    check_host_firewall
    check_published_ports
    return 0
  fi
  say "WireGuard"
  wg show "$WG_IF" 2>/dev/null || info "$WG_IF is down"
  say "Firewall"
  nft list table inet "$NFT_TABLE" 2>/dev/null || info "table inet $NFT_TABLE not loaded"
  check_published_ports
  say "SSH"
  if [ -f "$LOCK_FLAG" ]; then info "on the tunnel ($WG_SERVER_IP)"; else info "on all addresses"; fi
  if renumbering; then
    warn "address change pending: $RENUMBER_FROM_SERVER still up until '$INSTALLED_SELF confirm'"
  fi
  ss -tlnH "( sport = :22 )" | awk '{print "  listening: " $4}'
  "$(sshd_bin)" -T -C "user=$ADMIN_USER,host=check,addr=$WG_CLIENT_IP" 2>/dev/null \
    | grep -E '^(permitrootlogin|passwordauthentication|kbdinteractiveauthentication|allowusers|allowtcpforwarding) ' \
    | sed 's/^/  /'
  if systemctl is-active --quiet "$ROLLBACK_UNIT.timer"; then
    warn "rollback timer running; run '$INSTALLED_SELF confirm'"
  fi
  say "Updates"
  apt-config dump 2>/dev/null | grep -E 'APT::Periodic::Unattended-Upgrade|Automatic-Reboot' | sed 's/^/  /'
  update_status
}

# --- first run: updates and host name ----------------------------------------
# A fresh cloud image is often weeks behind, and unattended-upgrades only takes
# security updates, at night: the first run brings every package up to date
# once (INITIAL_UPGRADE; remembered in UPGRADE_FLAG). SET_HOSTNAME sets the
# Linux host name, e.g. to the gateway's public name, and tells cloud-init to
# keep it (Hetzner's images reset it from the server name on every boot).

UPGRADE_FLAG=$STATE_DIR/initial-upgrade-done
CLOUD_INIT_HOSTNAME=/etc/cloud/cloud.cfg.d/99-${STATE_DIR##*/}-hostname.cfg
REBOOT_REQUIRED=/var/run/reboot-required

check_first_run_settings() {
  INITIAL_UPGRADE=${INITIAL_UPGRADE:-yes}
  case $INITIAL_UPGRADE in yes|no) ;; *) die "INITIAL_UPGRADE must be yes or no" ;; esac
  SET_HOSTNAME=${SET_HOSTNAME:-}
  SET_HOSTNAME=${SET_HOSTNAME,,}
  SET_HOSTNAME=${SET_HOSTNAME%.}
  [ -z "$SET_HOSTNAME" ] || { [ ${#SET_HOSTNAME} -le 253 ] \
    && [[ $SET_HOSTNAME =~ ^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$ ]]; } \
    || die "SET_HOSTNAME '$SET_HOSTNAME' is not a host name (e.g. gw.acme.example)"
}

initial_upgrade() {
  [ "$INITIAL_UPGRADE" = yes ] && [ ! -f "$UPGRADE_FLAG" ] || return 0
  say "Updates (first run: apt-get full-upgrade)"
  export DEBIAN_FRONTEND=noninteractive NEEDRESTART_MODE=a
  apt-get update -q >/dev/null
  apt-get full-upgrade -y -q -o Dpkg::Options::=--force-confdef -o Dpkg::Options::=--force-confold >/dev/null
  install -d -m 700 "$STATE_DIR"
  date -u +%Y-%m-%dT%H:%M:%SZ > "$UPGRADE_FLAG"
  info "all packages up to date (once; later updates come by unattended-upgrades)"
}

set_hostname() {
  [ -n "$SET_HOSTNAME" ] || return 0
  say "Host name"
  local current entry hosts
  current=$(hostnamectl --static 2>/dev/null || cat /etc/hostname 2>/dev/null || true)
  if [ "$current" = "$SET_HOSTNAME" ] && [ "$(hostname)" = "$SET_HOSTNAME" ]; then
    info "$SET_HOSTNAME (unchanged)"
  else
    if ! hostnamectl set-hostname "$SET_HOSTNAME" 2>/dev/null; then
      printf '%s\n' "$SET_HOSTNAME" > /etc/hostname
      hostname "$SET_HOSTNAME"
    fi
    info "$SET_HOSTNAME (was ${current:-not set})"
  fi
  entry="127.0.1.1 $SET_HOSTNAME"
  [ "${SET_HOSTNAME%%.*}" = "$SET_HOSTNAME" ] || entry="$entry ${SET_HOSTNAME%%.*}"
  if ! grep -qxF "$entry" /etc/hosts; then
    # Rewritten in place (not renamed): /etc/hosts may be a mount.
    hosts=$(awk -v entry="$entry" '/^127\.0\.1\.1[ \t]/ { if (!done) print entry; done = 1; next } { print } END { if (!done) print entry }' /etc/hosts)
    printf '%s\n' "$hosts" > /etc/hosts
  fi
  info "/etc/hosts: $entry"
  if [ -d /etc/cloud/cloud.cfg.d ]; then
    write_if_changed "$CLOUD_INIT_HOSTNAME" 644 <<EOF || true
# Written by serversetup.sh (SET_HOSTNAME): keep the host name and /etc/hosts.
preserve_hostname: true
manage_etc_hosts: false
EOF
    info "cloud-init keeps it ($CLOUD_INIT_HOSTNAME)"
  fi
}

prepare_host() {
  check_first_run_settings
  initial_upgrade
  set_hostname
}

reboot_hint() {
  [ -f "$REBOOT_REQUIRED" ] || return 0
  local packages
  packages=""
  [ ! -f "$REBOOT_REQUIRED.pkgs" ] || packages=$(xargs < "$REBOOT_REQUIRED.pkgs" | cut -c1-100)
  echo
  warn "The updates need a reboot${packages:+ ($packages)}."
  info "Reboot once SSH works the way you want it (after '$INSTALLED_SELF confirm'): sudo reboot"
  [ "${AUTO_REBOOT:-}" != yes ] || info "Otherwise unattended-upgrades reboots at ${AUTO_REBOOT_TIME:-night}."
}

update_status() {
  if [ -f "$UPGRADE_FLAG" ]; then info "first full upgrade: $(cat "$UPGRADE_FLAG")"; else info "first full upgrade: not done"; fi
  [ ! -f "$REBOOT_REQUIRED" ] || warn "a reboot is pending (sudo reboot)"
}

cmd_setup() {
  if [ "$COLOC" = yes ]; then
    cmd_setup_colocated
    return 0
  fi
  # Before anything changes: never take over a gateway's tunnel.
  if [ ! -f "$WG_OURS" ] && [ -f "$WG_DIR/$WG_IF.conf" ]; then
    die "$WG_DIR/$WG_IF.conf exists and was not written by this script (a gateway's tunnel?); CO_LOCATED=no would overwrite it. Use CO_LOCATED=auto, or move that file away first."
  fi
  check_wg_net_free
  prepare_host
  install_packages
  install_self
  setup_admin_user
  plan_renumber
  setup_wireguard
  firewall_step
  harden_ssh
  setup_unattended_upgrades
  install_docker
  save_settings
  print_client_config
  move_ssh_to_tunnel
  print_summary
  check_published_ports
  reboot_hint
}

# Up to MindooDB 0.5.2 this name belonged to what is docker-setup.sh now. Its update
# goes on working; and whoever expects the old questions on a server that runs
# already should not lose SSH on the public address by surprise.
old_name() {
  local here
  here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
  [ -f "$here/docker-setup.sh" ] || return 0
  if [ "${1:-}" = --update ]; then
    warn "This is docker-setup.sh now. Calling it (from next time: ./install.sh update)."
    cd "$here"
    exec bash docker-setup.sh --update
  fi
  if [ $# = 0 ] && [ -f "$here/docker-compose.override.yml" ] && [ ! -f "$STATE_FILE" ]; then
    die "A MindooDB server from docker-setup.sh (formerly serversetup.sh) runs here.
       To update it:        ./install.sh update
       To change its setup: bash docker-setup.sh
       To harden this host (WireGuard, firewall, SSH only over the tunnel): sudo ./serversetup.sh setup"
  fi
}

main() {
  old_name "$@"
  local cmd=${1:-setup}
  case $cmd in
    -h|--help|help) sed -n '2,/^set -euo/p' "${BASH_SOURCE[0]}" | sed '$d; s/^# \{0,1\}//'; exit 0 ;;
  esac
  check_system
  load_settings
  decide_colocated
  case $cmd in
    setup)    cmd_setup ;;
    client)   [ "$COLOC" = no ] || die "Next to a gateway: its own serversetup.sh has the tunnel's client config"
              SERVER_PUBLIC_KEY=$(wg pubkey < "$WG_DIR/$WG_IF.key"); print_client_config ;;
    status)   cmd_status ;;
    confirm)  [ "$COLOC" = no ] || die "Next to a gateway: SSH belongs to its serversetup.sh"; cmd_confirm ;;
    rollback) [ "$COLOC" = no ] || die "Next to a gateway: SSH belongs to its serversetup.sh"; cmd_rollback ;;
    *) die "Unknown command '$cmd' (setup, client, status, confirm, rollback, help)" ;;
  esac
}

main "$@"
