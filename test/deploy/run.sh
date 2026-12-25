#!/usr/bin/env bash
# install.sh end to end, locally, without real DNS or certificates:
#
#   test/deploy/run.sh [work-dir]
#
# Copies the repository to a work directory and runs install.sh there:
#   * dry run: shows everything, writes nothing; bad settings are refused
#   * a taken HTTPS port: stops before starting anything
#   * installation with Pebble as ACME CA (a real certificate by TLS-ALPN-01)
#     and the public identity of a system admin; a login as that admin
#   * a second run: identity, password and own settings stay
#   * backup; update; an update whose server does not start goes back
#   * a server from docker-setup.sh: update, then ADOPT=yes with its data
#
# Docker Desktop: Caddy and Pebble use the network of Docker's VM; the test
# reaches Caddy through a small forwarder. KEEP=1 leaves everything running.
set -euo pipefail
ROOT=$(cd "$(dirname "$0")/../.." && pwd)
WORK=${1:-$(mktemp -d)}/mindoodb
HOST=sync.acme.test
HTTPS_PORT=26143 HTTP_PORT=26180 SERVER_PORT=26161 FWD_PORT=26144 PEBBLE_PORT=26114
export COMPOSE_PROJECT_NAME=mindoodb-deploy-test
pass() { printf '\033[32mok\033[0m  %s\n' "$*"; }
fail() { printf '\033[31mFAIL\033[0m %s\n' "$*"; exit 1; }
mode() { stat -c %a "$1" 2>/dev/null || stat -f %Lp "$1"; }

mkdir -p "$WORK"
STATE="$WORK/../state"; mkdir -p "$STATE"; STATE=$(cd "$STATE" && pwd)
(cd "$ROOT" && tar -cf - --exclude ./node_modules --exclude ./dist --exclude ./.git --exclude ./.env --exclude './docker-compose.override*' --exclude ./server.env .) | tar -xf - -C "$WORK"
cd "$WORK"
image_before=$(docker image inspect -f '{{.Id}}' mindoodb-server 2>/dev/null || true)
cleanup() {
  [ "${KEEP:-}" != 1 ] || return 0
  docker compose down -v >/dev/null 2>&1 || true
  docker rm -f "$COMPOSE_PROJECT_NAME-forward" "$COMPOSE_PROJECT_NAME-other" >/dev/null 2>&1 || true
  docker image rm mindoodb-server:previous >/dev/null 2>&1 || true
  # The image this machine had under that name.
  if [ -n "$image_before" ]; then docker tag "$image_before" mindoodb-server 2>/dev/null || true; fi
}
trap cleanup EXIT
run() { # run <log> <VAR=value ...> -- <arguments of install.sh>: without a terminal
  local log=$1; shift
  local -a vars=(); while [ "$1" != -- ]; do vars+=("$1"); shift; done; shift
  env "${vars[@]}" python3 -c 'import os, sys; os.setsid(); os.execvp("sh", ["sh", "./install.sh"] + sys.argv[1:])' "$@" </dev/null >"$STATE/$log.log" 2>&1
}
show() { tail -40 "$STATE/$1.log"; }

VM_IP=$(docker run --rm --network host busybox ip route get 1.1.1.1 | sed -n 's/.* src \([^ ]*\).*/\1/p')

echo "-- dry run"
base=(SERVER_HOSTNAME=Sync.Acme.Test SERVER_NAME=server1/acme ADMIN_EMAIL=admin@acme.test SERVER_IPV4="$VM_IP" SERVER_IPV6=
  SERVERSETUP_STATE=/nonexistent DATA_DIR="$WORK/../data")
run dry "${base[@]}" SYSTEM_ADMIN=none -- --dry-run || { show dry; fail "dry run"; }
grep -q "Nothing was changed" "$STATE/dry.log" && grep -q "$HOST.  300  IN  A     $VM_IP" "$STATE/dry.log" || { show dry; fail "dry run output"; }
[ ! -e .env ] && [ ! -e server.env ] && [ ! -e "$WORK/../data" ] || fail "the dry run wrote files"
run bad1 "${base[@]}" SYSTEM_ADMIN=none SERVER_NAME=server1 -- --dry-run && fail "a name without organization accepted"
run bad2 "${base[@]}" SYSTEM_ADMIN=none HTTPS_PORT=8443 -- --dry-run && fail "Let's Encrypt on another port accepted"
run bad3 "${base[@]}" -- --dry-run && fail "no system admin and no terminal accepted"
pass "dry run writes nothing; bad settings are refused"

cat >"$STATE/pebble-config.json" <<JSON
{ "pebble": { "listenAddress": "0.0.0.0:$PEBBLE_PORT", "managementListenAddress": "0.0.0.0:$((PEBBLE_PORT + 1))",
  "certificate": "test/certs/localhost/cert.pem", "privateKey": "test/certs/localhost/key.pem",
  "httpPort": 5002, "tlsPort": $HTTPS_PORT, "ocspResponderURL": "", "externalAccountBindingRequired": false } }
JSON
id=$(docker create ghcr.io/letsencrypt/pebble:latest)
docker cp -q "$id:/test/certs/pebble.minica.pem" "$STATE/minica.pem"; docker rm "$id" >/dev/null
export PEBBLE_TARGET=$VM_IP PEBBLE_DNS_PORT=$((PEBBLE_PORT + 2)) PEBBLE_DNS_ADMIN_PORT=$((PEBBLE_PORT + 3))
export PEBBLE_CONFIG="$STATE/pebble-config.json" PEBBLE_MINICA="$STATE/minica.pem"
docker rm -f "$COMPOSE_PROJECT_NAME-forward" "$COMPOSE_PROJECT_NAME-other" >/dev/null 2>&1 || true
docker run -d --name "$COMPOSE_PROJECT_NAME-forward" -p "127.0.0.1:$FWD_PORT:$FWD_PORT" alpine/socat \
  "tcp-listen:$FWD_PORT,fork,reuseaddr" "tcp-connect:$VM_IP:$HTTPS_PORT" >/dev/null
# The root Pebble signs with, for the health check of install.sh.
get_root() {
  for _ in $(seq 1 600); do
    if docker run --rm --network host curlimages/curl -sk "https://127.0.0.1:$((PEBBLE_PORT + 1))/roots/0" >"$STATE/ca.new" 2>/dev/null \
      && grep -q BEGIN "$STATE/ca.new"; then mv "$STATE/ca.new" "$STATE/ca.pem"; return; fi
    sleep 2
  done
}

node "$ROOT/test/deploy/admin.mjs" create "$STATE/admin.json" "$STATE/admin.public.json"
all=("${base[@]}" SYSTEM_ADMIN_FILE="$STATE/admin.public.json" DNS_CHECK=skip HTTPS_PORT=$HTTPS_PORT HTTP_PORT=$HTTP_PORT SERVER_PORT=$SERVER_PORT
  ACME_DIRECTORY="https://127.0.0.1:$PEBBLE_PORT/dir" ACME_CA_ROOT=pebble COMPOSE_EXTRA_FILES=test/deploy/compose.pebble.yml
  HEALTH_CA_FILE="$STATE/ca.pem" HEALTH_ADDRESS="127.0.0.1:$FWD_PORT" CERT_WAIT=120)

echo "-- a taken port"
docker run -d --name "$COMPOSE_PROJECT_NAME-other" -p "$HTTPS_PORT:443" alpine/socat tcp-listen:443,fork exec:/bin/cat >/dev/null
run busy "${all[@]}" -- && fail "went ahead on a taken port"
grep -q "Port $HTTPS_PORT is taken" "$STATE/busy.log" && grep -q TLS_PASSTHROUGH "$STATE/busy.log" || { show busy; fail "unexpected failure"; }
[ ! -e .env ] || fail "files written despite the taken port"
docker rm -f "$COMPOSE_PROJECT_NAME-other" >/dev/null
pass "stops before starting anything and names the ways out"

echo "-- installation"
get_root & root_pid=$!
run install "${all[@]}" -- || { show install; fail "install.sh"; }
kill "$root_pid" 2>/dev/null || true
grep -q "No valid certificate yet" "$STATE/install.log" && { show install; fail "no certificate"; }
[ "$(mode .env)" = 600 ] && [ "$(mode "$STATE/../data/.server_unlock")" = 600 ] || fail "secrets readable for others"
visit() { curl -fsS --max-time 10 --cacert "$STATE/ca.pem" --connect-to "$HOST:$HTTPS_PORT:127.0.0.1:$FWD_PORT" "https://$HOST:$HTTPS_PORT$1"; }
visit /health >/dev/null
docker compose port mindoodb 1661 | grep -qx "127.0.0.1:$SERVER_PORT" || fail "the server's own port is public"
login() { NODE_EXTRA_CA_CERTS="$STATE/ca.pem" node "$ROOT/test/deploy/admin.mjs" login "$STATE/admin.json" "$HOST" "$FWD_PORT"; }
login || fail "the system admin cannot log in"
pass "certificate, server only behind Caddy, the system admin logs in"

echo "-- again"
identity=$(cat "$STATE/../data/server/server.identity.json") password=$(cat "$STATE/../data/.server_unlock")
echo "MINDOODB_JSON_BODY_LIMIT=7mb" >>server.env
same() { [ "$(cat "$STATE/../data/server/server.identity.json")" = "$identity" ] && [ "$(cat "$STATE/../data/.server_unlock")" = "$password" ]; }
run again "${all[@]}" -- || { show again; fail "second run"; }
same && grep -q "7mb" server.env && docker compose exec -T mindoodb env | grep -qx "MINDOODB_JSON_BODY_LIMIT=7mb" || fail "second run changed something"
grep -c publicsignkey "$STATE/../data/server/config.json" | grep -qx 1 || fail "the admin is in config.json twice"
login || fail "login after the second run"
pass "identity, password and settings stay"

echo "-- backup and update"
run backup X=1 -- backup || { show backup; fail "backup"; }
tar -tzf "$STATE"/../data/backups/*.tgz | grep -qx "server/server.identity.json" && tar -tzf "$STATE"/../data/backups/*.tgz | grep -qx .env || fail "backup incomplete"
[ "$(mode "$(ls "$STATE"/../data/backups/*.tgz)")" = 600 ] || fail "backup readable for others"
sed -i.bak 's/"version": "[^"]*"/"version": "99.0.0"/' package.json
run update FETCH=no -- update || { show update; fail "update"; }
grep -q "version 99.0.0 is running" "$STATE/update.log" && login || { show update; fail "update"; }
good=$(docker image inspect -f '{{.Id}}' mindoodb-server)
cp src/node/server/Dockerfile "$STATE/Dockerfile"
printf 'ENTRYPOINT ["node", "-e", "console.error(\\"broken on purpose\\"); process.exit(1)"]\n' >>src/node/server/Dockerfile
run broken FETCH=no HEALTH_WAIT=20 -- update && fail "a broken update counted as good"
grep -q "broken on purpose" "$STATE/broken.log" && grep -q "runs the old version again" "$STATE/broken.log" || { show broken; fail "broken update"; }
[ "$(docker image inspect -f '{{.Id}}' mindoodb-server)" = "$good" ] && same && login || fail "the old version does not run"
cp "$STATE/Dockerfile" src/node/server/Dockerfile
pass "backup; update; a broken update goes back to the old version"

echo "-- a server from docker-setup.sh"
docker compose down -v >/dev/null 2>&1
mkdir "$WORK/../old"; mv "$STATE/../data/server" "$STATE/../data/.server_unlock" "$WORK/../old/"
rm .env server.env
# Data directory, network, address, port.
printf '%s\nb\n127.0.0.1\n%s\n' "$WORK/../old" "$SERVER_PORT" | bash serversetup.sh --update >"$STATE/old.log" 2>&1 || { show old; fail "serversetup.sh --update"; }
grep -q "docker-setup.sh now" "$STATE/old.log" && [ -f docker-compose.override.yml ] || { show old; fail "the old call"; }
if out=$(bash serversetup.sh 2>&1); then fail "serversetup.sh would harden this host unasked"; fi
grep -q "install.sh update" <<<"$out" || fail "no hint: $out"
docker compose up -d >/dev/null 2>&1
run old-update FETCH=no -- update || { show old-update; fail "update"; }
run old-install "${all[@]}" -- && fail "took over the old server without being asked"
grep -q "ADOPT=yes" "$STATE/old-install.log" || { show old-install; fail "no hint"; }
adopt=(); for v in "${all[@]}"; do case "$v" in DATA_DIR=*) ;; *) adopt+=("$v") ;; esac; done
rm -f "$STATE/ca.pem"; get_root & root_pid=$!
run adopt "${adopt[@]}" ADOPT=yes -- || { show adopt; fail "ADOPT=yes"; }
kill "$root_pid" 2>/dev/null || true
[ ! -e docker-compose.override.yml ] && grep -q '^MINDOODB_CORS_ORIGIN=http' server.env || fail "the old settings"
[ "$(cat "$WORK/../old/server/server.identity.json")" = "$identity" ] && login || { show adopt; fail "the adopted server"; }
pass "updated as it was, then behind Caddy with its data"
echo "all passed"
