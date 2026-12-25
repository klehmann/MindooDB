#!/usr/bin/env bash
# End-to-end test for serversetup.sh's tunnel network (WG_NET) and changing it
# on a server whose SSH is already on the tunnel. Two privileged containers: a
# "server" running serversetup.sh and a "mac" with the WireGuard client.
#
#   test/serversetup/renumber.sh [path/to/serversetup.sh]
#   OLD_SCRIPT=old-serversetup.sh test/serversetup/renumber.sh   first setup with
#                                 an older version, as on a running server
#
# Needs Docker with WireGuard in the kernel (Docker Desktop has it).
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
script=${1:-$here/../../serversetup.sh}
setup_name=$(basename "$script")
installed=$(grep -m1 '^INSTALLED_SELF=' "$script" | cut -d= -f2)
prefix=$(grep -m1 '^PREFIX=' "$script" | cut -d= -f2 || true)
installed=${installed//\$PREFIX/$prefix}
admin=$(grep -m1 -oE 'ADMIN_USER:-[a-z]+|DEFAULT_ADMIN_USER=[a-z]+' "$script" | sed 's/.*[-=]//')
default_server=$(grep -m1 -oE 'WG_SERVER_IP=[0-9.]+' "${OLD_SCRIPT:-$script}" | cut -d= -f2)
default_client=$(grep -m1 -oE 'WG_CLIENT_IP=[0-9.]+' "${OLD_SCRIPT:-$script}" | cut -d= -f2)
default_net=${default_server%.*}.0/24

net=serversetup-test-$$ img=serversetup-test
cleanup() { docker rm -f "$net-server" "$net-mac" >/dev/null 2>&1 || true; docker network rm "$net" >/dev/null 2>&1 || true; }
trap cleanup EXIT
pass() { printf '\033[32mok\033[0m  %s\n' "$*"; }
fail() { printf '\033[31mFAIL\033[0m %s\n' "$*"; exit 1; }

docker build -q -t "$img" "$here" >/dev/null
docker network create "$net" >/dev/null
for c in server mac; do
  docker run -d --name "$net-$c" --hostname "$c" --network "$net" --privileged "$img" >/dev/null
done
S() { docker exec -i "$net-server" bash -c "$*"; }
M() { docker exec -i "$net-mac" bash -c "$*"; }
docker cp "${OLD_SCRIPT:-$script}" "$net-server:/root/$setup_name"
S "/usr/sbin/sshd"
server_ip=$(docker inspect -f "{{(index .NetworkSettings.Networks \"$net\").IPAddress}}" "$net-server")
M "ssh-keygen -q -t ed25519 -N '' -f /root/.ssh/id_ed25519"
pub=$(M "cat /root/.ssh/id_ed25519.pub")
SSH="ssh -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o LogLevel=ERROR -o ConnectTimeout=5 -o BatchMode=yes"
mac_tunnel() {  # copy the client config the server wrote and (re)start the tunnel
  S "cat /etc/wireguard/clients/mac.conf" | M "cat > /etc/wireguard/wg0.conf; chmod 600 /etc/wireguard/wg0.conf; wg-quick down wg0 >/dev/null 2>&1; wg-quick up wg0 >/dev/null 2>&1"
}
run_setup() { S "cd /root && $* ./$setup_name" > /tmp/serversetup-test.log 2>&1 || { cat /tmp/serversetup-test.log; fail "serversetup.sh: $*"; }; }
addrs() { S "ip -4 -o address show dev wg0 | awk '{print \$4}' | sort | xargs"; }
listening() { S "ss -tlnH '( sport = :22 )' | awk '{print \$4}' | sort | xargs"; }

# 1. Settings checks (no changes made when they fail)
check=$setup_name
if [ -n "${OLD_SCRIPT:-}" ]; then docker cp "$script" "$net-server:/root/new-$setup_name"; check=new-$setup_name; fi
S "cd /root && WG_SERVER_IP=10.20.0.1 WG_CLIENT_IP=10.21.0.2 ./$check status" >/dev/null 2>&1 \
  && fail "different networks accepted" || pass "server and Mac in different networks rejected"
S "cd /root && WG_NET=10.20.0.0/24 WG_CLIENT_IP=10.20.0.255 ./$check status" >/dev/null 2>&1 \
  && fail "broadcast address accepted" || pass "broadcast address rejected"

# 2. Fresh setup with the script's default network, SSH onto the tunnel
run_setup "SSH_LOCKDOWN=force WG_WAIT=0 INSTALL_DOCKER=no SUDO_NOPASSWD=yes ADMIN_PASSWORD=test WG_ENDPOINT=$server_ip ADMIN_SSH_KEY='$pub'"
[ "$(addrs)" = "$default_server/24" ] || fail "wg0 has $(addrs), expected $default_server/24"
pass "default tunnel $default_net (server $default_server)"
mac_tunnel
M "$SSH $admin@$default_server true" || fail "no SSH over the tunnel"
[ "$(listening)" = "$default_server:22" ] || fail "sshd listens on $(listening)"
pass "SSH only on $default_server"
# An open session over the old address (like the one you change things from)
docker exec -d "$net-mac" bash -c "$SSH $admin@$default_server 'echo up > /tmp/held; sleep 300'"
sleep 2
grep -q "$default_client:" <<< "$(S "ss -tnH state established '( sport = :22 )'")" || fail "held session not open"
# The version under test from here on (with OLD_SCRIPT, an update in place)
[ -z "${OLD_SCRIPT:-}" ] || docker cp "$script" "$net-server:/root/$setup_name"

# 3. Change to 10.10.0.0/24 while connected over the old address
run_setup "WG_NET=10.10.0.0/24"
[ "$(addrs)" = "10.10.0.1/24 $default_server/24" ] || fail "during the change wg0 has $(addrs)"
[ "$(listening)" = "10.10.0.1:22 $default_server:22" ] || fail "during the change sshd listens on $(listening)"
grep -q "Address = 10.10.0.2/32" <(S "cat /etc/wireguard/clients/mac.conf") || fail "client config not updated"
grep -q "$default_client:" <<< "$(S "ss -tnH state established '( sport = :22 )'")" || fail "held session dropped"
M "$SSH $admin@$default_server true" || fail "old address no longer reachable before confirm"
pass "old and new address up side by side; open session survived"
grep -q "address change pending" <<< "$(S "$installed status" 2>&1)" || fail "status does not show the pending change"
M "$SSH $admin@$default_server sudo $installed confirm" >/dev/null 2>&1 \
  && fail "confirm accepted without a login over the new address" || pass "confirm refused before the Mac moved"
run_setup ""   # a second run keeps the pending change as it is
[ "$(addrs)" = "10.10.0.1/24 $default_server/24" ] || fail "second run changed wg0 to $(addrs)"
pass "second run keeps both addresses"

# 4. Mac moves to the new address and confirms
mac_tunnel
M "$SSH $admin@10.10.0.1 sudo $installed confirm" >/dev/null || fail "confirm over the new address"
[ "$(addrs)" = "10.10.0.1/24" ] || fail "after confirm wg0 has $(addrs)"
[ "$(listening)" = "10.10.0.1:22" ] || fail "after confirm sshd listens on $(listening)"
S "grep -c ListenAddress /etc/ssh/sshd_config.d/01-*-listen.conf" | grep -qx 1 || fail "old ListenAddress left"
S "grep AllowedIPs /etc/wireguard/wg0.conf" | grep -qx "AllowedIPs = 10.10.0.2/32" || fail "old AllowedIPs left"
S "test ! -e /etc/*-serversetup/renumber.env" || fail "renumber.env left"
M "$SSH $admin@10.10.0.1 true" || fail "new address not reachable after confirm"
pass "confirm: only 10.10.0.1 left, SSH works"

# 5. Change again and let it roll back instead
run_setup "WG_NET=10.13.0.0/24"
S "$installed rollback" >/dev/null 2>&1 || fail "rollback"
S "test ! -e /etc/*-serversetup/renumber.env" || fail "renumber.env left after rollback"
[ "$(listening)" = "0.0.0.0:22 [::]:22" ] || fail "after rollback sshd listens on $(listening)"
run_setup "SSH_LOCKDOWN=force"
[ "$(addrs)" = "10.13.0.1/24" ] || fail "after rollback + setup wg0 has $(addrs)"
[ "$(listening)" = "10.13.0.1:22" ] || fail "after rollback + setup sshd listens on $(listening)"
pass "rollback, then setup: only the new network"
echo "all passed ($setup_name)"
