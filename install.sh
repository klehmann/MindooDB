#!/bin/sh
# MindooDB server on the internet: the server and Caddy (TLS with a Let's Encrypt
# certificate) on this host. Needs only Docker with the compose plugin. Run
# serversetup.sh first on a fresh server (updates, firewall, WireGuard, Docker).
# For a laptop, a router or a network of your own see docker-setup.sh.
#
#   ./install.sh              set up, or change settings (asks what it does not know yet)
#   ./install.sh update       newer version: fetch, build, restart; goes back to the
#                             old image if the new one does not get healthy. Also for a
#                             server from docker-setup.sh
#   ./install.sh backup       stop, copy the data into <DATA_DIR>/backups, start again
#   ./install.sh status       containers, version, certificate
#   ./install.sh dns-check    compare the DNS records with public resolvers
#   ./install.sh --dry-run    show what it would write and do; changes nothing
#
# Answers are kept in .env (mode 600) and reused on every run. More settings of
# the server (MINDOODB_*, see README-server.md) go into server.env.
#
# Non-interactive: set SERVER_HOSTNAME (sync.acme.example), SERVER_NAME
# (server1/acme), ADMIN_EMAIL, and for the system admin SYSTEM_ADMIN_FILE (the
# public identity of an existing key, from "mindoodb-cli.sh identity:export-public")
# or SYSTEM_ADMIN=none. Optionally
#   DATA_DIR (../mindoodb-data), SERVER_PORT (1661, on 127.0.0.1),
#   HTTPS_PORT (443), HTTP_PORT (80; redirects to HTTPS), HTTP_REDIRECT=no,
#   PROXY=none (no Caddy: your own proxy forwards to 127.0.0.1:SERVER_PORT),
#   TRUST_PROXY (1: how many proxies are in front, e.g. 2 behind another one),
#   SERVER_IPV4, SERVER_IPV6 (for the DNS check; detected), DNS_CHECK=skip,
#   DNS_WAIT=<seconds>, CERT_WAIT=<seconds>, COMPOSE_EXTRA_FILES=a.yml:b.yml,
#   BACKUP=yes (update: a backup before it).
#
# A server from docker-setup.sh: ADOPT=yes ./install.sh puts it behind Caddy with
# the data where it is. The old override file is kept under another name.
#
# Next to a Mindoo gateway on the same host (port 443 is taken), one of:
#   BIND_ADDRESS="203.0.113.8 2001:db8::8"  Caddy listens on these addresses only
#                (a second IP of the server); the gateway keeps its own
#   BIND_ADDRESS=127.0.0.1 HTTPS_PORT=8444 HTTP_REDIRECT=no BEHIND_FRONT=yes
#                and TLS_PASSTHROUGH="sync.acme.example=127.0.0.1:8444" in the
#                gateway's own install.sh: its Caddy passes this name through
#
# Tests (test/deploy/run.sh): ACME_DIRECTORY, ACME_CA_ROOT (Caddy trusts
# /etc/caddy/acme-ca-root.pem, mounted by an extra compose file), HEALTH_CA_FILE,
# HEALTH_ADDRESS, SERVERSETUP_STATE, FETCH=no (update: use the files as they are).
set -eu

REPO=${MINDOODB_REPO:-klehmann/MindooDB}
REF=${MINDOODB_REF:-main}
IMAGE=mindoodb-server
SERVERSETUP_STATE=${SERVERSETUP_STATE:-/etc/mindoodb-serversetup/serversetup.env}

say() { printf '\n\033[1m%s\033[0m\n' "$*"; }
warn() { printf '\033[33mWARNING:\033[0m %s\n' "$*" >&2; }
die() { printf '\033[31mERROR:\033[0m %s\n' "$*" >&2; exit 1; }

cd "$(dirname "$0")"
COMMAND=install
DRY_RUN=${DRY_RUN:-no}
for arg in "$@"; do
  case "$arg" in
    --dry-run|-n) DRY_RUN=yes ;;
    -h|--help) sed -n '2,/^set -eu/p' "$0" | sed '$d; s/^# \{0,1\}//'; exit 0 ;;
    -*) die "Unknown option \"$arg\" (--dry-run, --help)" ;;
    *) COMMAND=$arg ;;
  esac
done
case "$COMMAND" in
  install|update|backup|status|dns-check) ;;
  *) die "Unknown command \"$COMMAND\" (install, update, backup, status, dns-check; --dry-run)" ;;
esac
[ "$DRY_RUN" = no ] || [ "$COMMAND" = install ] || die "--dry-run is for the installation only"
[ -f docker-compose.yml ] && [ -f compose.prod.yml ] || die "Run this from a checkout of $REPO"
if [ "$DRY_RUN" != yes ]; then
  command -v curl >/dev/null 2>&1 || die "curl is required (apt-get install curl)"
  command -v docker >/dev/null 2>&1 || die "Docker is required (serversetup.sh installs it; or https://docs.docker.com/engine/install/)"
  docker compose version >/dev/null 2>&1 || die "The Docker compose plugin is required"
fi

# --- settings ------------------------------------------------------------------
# Kept in .env: compose reads it, and the next run of this script too. A value
# in the environment wins over the saved one.
SAVED="SERVER_HOSTNAME SERVER_NAME ADMIN_EMAIL DATA_DIR SERVER_PORT SERVER_UID SERVER_GID
SERVER_ENV_FILE SERVER_IPV4 SERVER_IPV6 PROXY HTTPS_PORT HTTP_PORT HTTP_REDIRECT BIND_ADDRESS
BEHIND_FRONT TRUST_PROXY CADDY_IMAGE ACME_DIRECTORY ACME_CA_ROOT COMPOSE_FILE"
load_file() { # load_file <file> <names>: KEY=VALUE lines, only the given keys, only when unset
  [ -f "$1" ] || return 0
  while IFS= read -r line || [ -n "$line" ]; do
    case "$line" in ''|'#'*) continue ;; esac
    key=${line%%=*}; value=${line#*=}
    case "$key" in ''|*[!A-Za-z0-9_]*) continue ;; esac
    # shellcheck disable=SC2086,SC2116
    case " $(echo $2) " in *" $key "*) ;; *) continue ;; esac
    eval "isset=\${$key+x}"
    [ -n "$isset" ] || eval "$key=\$value"
  done <"$1"
}
load_file .env "$SAVED"
# The ports serversetup.sh opened in the firewall.
[ -r "$SERVERSETUP_STATE" ] && load_file "$SERVERSETUP_STATE" "HTTPS_PORT HTTP_PORT"

# From docker-setup.sh: compose finds docker-compose.override.yml by itself.
OVERRIDE=docker-compose.override.yml
INSTALLED=no
case "${COMPOSE_FILE:-}" in *compose.prod.yml*) INSTALLED=yes ;; esac
old_mount() { sed -n 's/^ *- *"\{0,1\}\(.*\):\/data[:"].*/\1/p' "$OVERRIDE" | head -1; }
old_user() { sed -n 's/^ *user: *"\{0,1\}\([0-9]*\):\([0-9]*\)"\{0,1\} *$/\1 \2/p' "$OVERRIDE" | head -1; }
compose() { docker compose "$@"; }

# --- update --------------------------------------------------------------------
version() { sed -n 's/^ *"version": *"\([^"]*\)".*/\1/p' package.json | head -1; }
server_id() { compose ps -q mindoodb 2>/dev/null | head -1; }
# Asked inside the container: works for every port and network setting.
server_healthy() {
  id=$(server_id); [ -n "$id" ] || return 1
  [ "$(docker inspect -f '{{.State.Running}}' "$id" 2>/dev/null)" = true ] || return 1
  port=$(docker inspect -f '{{range .Args}}{{println .}}{{end}}' "$id" | awk 'p { print; exit } $0 == "--port" || $0 == "-p" { p = 1 }')
  docker exec "$id" wget -q -T 5 -O /dev/null "http://127.0.0.1:${port:-1661}/health" 2>/dev/null
}
wait_healthy() { # wait_healthy <seconds>
  waited=0
  until server_healthy; do
    [ "$waited" -lt "$1" ] || return 1
    sleep 2; waited=$((waited + 2))
  done
}
build_image() {
  # The host's network for the build: Docker's own DNS fails on some hosts.
  docker build --pull --network host -f src/node/server/Dockerfile -t "$IMAGE" .
}
backup_data() {
  dir=$DATA_DIR
  [ -d "$dir/server" ] || die "No data in $dir/server"
  mkdir -p "$dir/backups"; chmod 700 "$dir/backups"
  file="$dir/backups/mindoodb-$(date +%Y%m%d-%H%M%S).tgz"
  running=$(server_id)
  say "Backup ($file)"
  [ -z "$running" ] || compose stop mindoodb
  ok=yes
  # shellcheck disable=SC2046
  (umask 077; tar -czf "$file" -C "$dir" server .server_unlock $([ -d "$dir/caddy" ] && echo caddy) \
    -C "$(pwd)" $(ls .env server.env "$OVERRIDE" 2>/dev/null)) || ok=no
  [ -z "$running" ] || compose start mindoodb
  [ $ok = yes ] || { rm -f "$file"; die "The backup failed (disk full?)"; }
  echo "  $(du -h "$file" | awk '{ print $1 }'); holds the server's identity and its password: keep it safe, on another machine"
}
if [ "$COMMAND" = update ] || [ "$COMMAND" = backup ]; then
  if [ $INSTALLED = no ]; then
    [ -f "$OVERRIDE" ] || die "No server here yet: run ./install.sh"
    DATA_DIR=$(old_mount); DATA_DIR=${DATA_DIR%/server}
  fi
fi
if [ "$COMMAND" = backup ]; then backup_data; exit 0; fi
if [ "$COMMAND" = update ]; then
  if [ "${FETCH:-yes}" = yes ]; then
    before=$(version)
    if [ -d .git ]; then
      say "Fetching the new version (git pull)"
      git pull --ff-only || die "git could not update this checkout (own changes in it?); nothing was changed"
    else
      say "Fetching $REPO ($REF)"
      new=$(mktemp -d)
      curl -fsSL "https://codeload.github.com/$REPO/tar.gz/$REF" -o "$new/new.tgz" && mkdir "$new/files" \
        && tar -xzf "$new/new.tgz" --strip-components 1 -C "$new/files" && [ -f "$new/files/install.sh" ] \
        || { rm -rf "${new:?}"; die "The download failed; nothing was changed"; }
      cp -R "$new/files/." .
      rm -rf "${new:?}"
    fi
    echo "  $before → $(version)"
    # The rest is up to the new version of this script.
    FETCH=no exec sh ./install.sh update
  fi
  previous=$(docker image inspect -f '{{.Id}}' "$IMAGE" 2>/dev/null || true)
  say "Building the image (version $(version)); the server keeps running"
  build_image || die "The build failed; the server still runs the old version"
  if [ -n "$previous" ]; then docker tag "$previous" "$IMAGE:previous"; fi
  [ "${BACKUP:-no}" != yes ] || backup_data
  say "Restarting"
  [ $INSTALLED = no ] || [ "${PROXY:-caddy}" = none ] || compose pull -q caddy || warn "Caddy was not updated"
  if ! compose up -d --no-build || ! wait_healthy "${HEALTH_WAIT:-90}"; then
    compose logs --no-log-prefix --tail 25 mindoodb >&2 || true
    [ -n "$previous" ] || die "The new version does not get healthy (see above)"
    warn "The new version does not get healthy (see above); going back to the old one"
    docker tag "$previous" "$IMAGE"
    compose up -d --no-build --force-recreate mindoodb
    wait_healthy "${HEALTH_WAIT:-90}" || die "The old version does not get healthy either: docker compose logs mindoodb"
    die "The server runs the old version again. The files here are the new ones; ./install.sh update tries again."
  fi
  # Images of earlier updates, nothing else on this host.
  docker image prune -f --filter "label=org.opencontainers.image.title=$IMAGE" >/dev/null 2>&1 || true
  say "Done: version $(version) is running"
  exit 0
fi

# Dry run: every file goes to a scratch directory, nothing runs.
if [ "$DRY_RUN" = yes ]; then
  OUT=$(mktemp -d "$(printf %s "${TMPDIR:-/tmp}" | sed "s,/*$,,")/mindoodb-install-dry-run.XXXXXX")
  ENV_FILE="$OUT/.env"
  [ -f .env ] && cp .env "$ENV_FILE"
  touch "$ENV_FILE"
else
  ENV_FILE=.env
fi
save() { # save KEY: write the current value of KEY into the .env file
  eval "value=\${$1:-}"
  tmp="$ENV_FILE.tmp.$$"
  (umask 077; { grep -v "^$1=" "$ENV_FILE" 2>/dev/null || true; printf '%s=%s\n' "$1" "$value"; } >"$tmp")
  mv "$tmp" "$ENV_FILE"
}

# A terminal is needed for questions even when the script itself is piped.
TTY=/dev/tty
(exec </dev/tty) 2>/dev/null || TTY=
ask() { # ask VAR "question" [default]
  eval "current=\${$1:-}"
  [ -z "$current" ] || return 0
  value=
  if [ -n "$TTY" ]; then
    printf '%s%s: ' "$2" "${3:+ [$3]}" >&2; read -r value <"$TTY" || value=""
  fi
  [ -n "$value" ] || value=${3:-}
  eval "$1=\$value"
}
lower() { printf '%s' "$1" | tr '[:upper:]' '[:lower:]' | sed 's/\.$//'; }
is_host() { printf '%s' "$1" | grep -Eq '^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$'; }

health_url() { echo "https://$SERVER_HOSTNAME$( [ "${HTTPS_PORT:-443}" = 443 ] || [ "${BEHIND_FRONT:-no}" = yes ] || echo ":$HTTPS_PORT")"; }
public_health() { # 0 when the server answers through Caddy with a valid certificate
  if [ "${PROXY:-caddy}" = none ]; then server_healthy; return; fi
  address=127.0.0.1
  # shellcheck disable=SC2086
  [ -z "${BIND_ADDRESS:-}" ] || { set -- $BIND_ADDRESS; address=$1; }
  case "$address" in *:*) address="[$address]" ;; esac
  set -- --connect-to "::${HEALTH_ADDRESS:-$address:$HTTPS_PORT}"
  [ -z "${HEALTH_CA_FILE:-}" ] || set -- "$@" --cacert "$HEALTH_CA_FILE"
  curl -fsS --max-time 5 "$@" "https://$SERVER_HOSTNAME/health" >/dev/null 2>&1
}

# --- DNS -----------------------------------------------------------------------
resolve() { # resolve <A|AAAA>: what public resolvers say about the host name (DNS over HTTPS)
  for doh in "https://cloudflare-dns.com/dns-query" "https://dns.google/resolve"; do
    curl -fsS --max-time 8 -H 'accept: application/dns-json' "$doh?name=$SERVER_HOSTNAME&type=$1" 2>/dev/null \
      | tr '{' '\n' | sed -n 's/.*"data" *: *"\([0-9a-fA-F.:]*\)".*/\1/p'
  done | sort -u
}
dns_check() {
  right=yes
  check() { # check <type> <wanted>
    found=$(resolve "$1" | xargs)
    if [ "$found" = "$2" ] && [ -n "$2" ]; then echo "  ok       $1 $2"
    elif [ -z "$found" ] && [ -n "$2" ]; then echo "  MISSING  $1 $2"; right=no
    elif [ -n "$found" ]; then echo "  WRONG    $1 $found (this server: ${2:-no such address})"; right=no; fi
  }
  echo "$SERVER_HOSTNAME:"
  check A "$SERVER_IPV4"
  check AAAA "$SERVER_IPV6"
  [ $right = yes ]
}
if [ "$COMMAND" = status ] || [ "$COMMAND" = dns-check ]; then
  if [ $INSTALLED = no ]; then
    [ "$COMMAND" = status ] && [ -f "$OVERRIDE" ] || die "Not installed yet: run ./install.sh"
    echo "Set up with docker-setup.sh, version $(version)"
    compose ps
    if server_healthy; then echo "healthy"; else echo "NOT healthy: docker compose logs mindoodb"; exit 1; fi
    exit 0
  fi
  if [ "$COMMAND" = dns-check ]; then dns_check; exit $?; fi
  echo "Version $(version), $(health_url), data in $DATA_DIR"
  compose ps
  if public_health; then echo "$(health_url)/health: ok"
  else echo "$(health_url)/health: not reachable with a valid certificate (yet)"; exit 1; fi
  exit 0
fi

# --- questions -----------------------------------------------------------------
if [ "$DRY_RUN" = yes ]; then say "MindooDB server (dry run: nothing is changed)"; else say "MindooDB server"; fi
if [ $INSTALLED = no ] && [ -f "$OVERRIDE" ]; then
  [ "${ADOPT:-no}" = yes ] || die "A server from docker-setup.sh runs from this directory.
       To update it:                         ./install.sh update
       To put it behind Caddy, data kept:    ADOPT=yes ./install.sh"
  DATA_DIR=$(old_mount)
  [ "$(basename "$DATA_DIR")" = server ] && [ -f "$DATA_DIR/server.identity.json" ] || die "Cannot tell the data directory from $OVERRIDE; set up by hand"
  DATA_DIR=${DATA_DIR%/server}
  # shellcheck disable=SC2046
  set -- $(old_user); SERVER_UID=${SERVER_UID:-${1:-}}; SERVER_GID=${SERVER_GID:-${2:-}}
  echo "Data of the server from docker-setup.sh: $DATA_DIR"
fi

PROXY=${PROXY:-caddy}
case "$PROXY" in caddy|none) ;; *) die "PROXY must be caddy or none" ;; esac
ask SERVER_HOSTNAME "Host name of this server (e.g. sync.acme.example)"
SERVER_HOSTNAME=$(lower "$SERVER_HOSTNAME")
is_host "$SERVER_HOSTNAME" || die "SERVER_HOSTNAME must be a host name such as sync.acme.example (not \"$SERVER_HOSTNAME\")"
DATA_DIR=${DATA_DIR:-../mindoodb-data}
IDENTITY="$DATA_DIR/server/server.identity.json"
if [ -f "$IDENTITY" ]; then
  SERVER_NAME=$(sed -n 's/.*"username" *: *"\([^"]*\)".*/\1/p' "$IDENTITY" | head -1)
else
  ask SERVER_NAME "Name of the server's identity: name and organization (e.g. server1/acme)"
  printf '%s' "$SERVER_NAME" | grep -Eqi '^(cn=)?[^/=]+(/(ou=)?[^/=]+)*/(o=)?[^/=]+$' || die "SERVER_NAME must name a server and an organization, e.g. server1/acme (not \"$SERVER_NAME\")"
fi
[ "$PROXY" = none ] || ask ADMIN_EMAIL "Admin e-mail (Let's Encrypt notices)"
[ "$PROXY" = none ] || [ -n "$ADMIN_EMAIL" ] || die "ADMIN_EMAIL is required (Let's Encrypt)"

SYSTEM_ADMIN_FILE=${SYSTEM_ADMIN_FILE:-}
if [ -n "$SYSTEM_ADMIN_FILE" ]; then
  [ -f "$SYSTEM_ADMIN_FILE" ] || die "SYSTEM_ADMIN_FILE: no file $SYSTEM_ADMIN_FILE"
  json_value() { tr -d '\n' <"$SYSTEM_ADMIN_FILE" | sed -n "s/.*\"$1\" *: *\"\([^\"]*\)\".*/\1/p"; }
  admin_name=$(json_value username); admin_key=$(json_value userSigningPublicKey)
  [ -n "$admin_name" ] && [ -n "$admin_key" ] || die "SYSTEM_ADMIN_FILE: $SYSTEM_ADMIN_FILE is not a public identity (username, userSigningPublicKey)"
elif [ ! -f "$IDENTITY" ] && [ -z "$TTY" ] && [ "${SYSTEM_ADMIN:-}" != none ]; then
  die "No terminal to create a system admin: set SYSTEM_ADMIN_FILE (the public identity of an existing key) or SYSTEM_ADMIN=none"
fi

detect_ip() { # detect_ip 4|6: the source address of the default route
  if [ "$1" = 4 ]; then target=1.1.1.1; else target=2606:4700:4700::1111; fi
  ip "-$1" route get "$target" 2>/dev/null | sed -n 's/.* src \([^ ]*\).*/\1/p' | head -1
}
BEHIND_FRONT=${BEHIND_FRONT:-no}
first() { for a in ${BIND_ADDRESS:-}; do case "$a" in $1) echo "$a"; return ;; esac; done; }
if [ -n "${BIND_ADDRESS:-}" ] && [ "$BEHIND_FRONT" = no ]; then
  SERVER_IPV4=${SERVER_IPV4:-$(first '*.*')}
  SERVER_IPV6=${SERVER_IPV6-$(first '*:*')}
fi
SERVER_IPV4=${SERVER_IPV4:-$(detect_ip 4)}
SERVER_IPV6=${SERVER_IPV6-$(detect_ip 6)}
[ -n "$SERVER_IPV4" ] || ask SERVER_IPV4 "Public IPv4 of this server"
[ -n "$SERVER_IPV4" ] || die "The server's public IPv4 is required (SERVER_IPV4)"
case "$SERVER_IPV4" in 10.*|192.168.*|172.1[6-9].*|172.2[0-9].*|172.3[01].*)
  warn "$SERVER_IPV4 is a private address; set SERVER_IPV4 to the public one" ;;
esac

HTTPS_PORT=${HTTPS_PORT:-443}
HTTP_PORT=${HTTP_PORT:-80}
HTTP_REDIRECT=${HTTP_REDIRECT:-yes}
SERVER_PORT=${SERVER_PORT:-1661}
TRUST_PROXY=${TRUST_PROXY:-1}
for port in "$HTTPS_PORT" "$HTTP_PORT" "$SERVER_PORT"; do
  case "$port" in ''|*[!0-9]*) die "\"$port\" is not a port" ;; esac
done
if [ "$PROXY" = caddy ] && [ "$HTTPS_PORT" != 443 ] && [ "$BEHIND_FRONT" = no ] && [ -z "${ACME_DIRECTORY:-}" ]; then
  die "The certificate needs port 443 (Let's Encrypt connects there); HTTPS_PORT is $HTTPS_PORT. Behind a gateway's Caddy that passes this name through: BEHIND_FRONT=yes"
fi
# The user the container runs as owns the data: whoever installs, or 1000 for root.
if [ -z "${SERVER_UID:-}" ]; then
  if [ "$(id -u)" = 0 ]; then SERVER_UID=1000; SERVER_GID=1000; else SERVER_UID=$(id -u); SERVER_GID=$(id -g); fi
fi

# --- port 443: another service on this host? ---------------------------------------
# Caddy uses the host's network. If something else holds the port on the
# addresses Caddy would bind, stop before starting anything and explain.
port_users() { # port_users <port>: listeners on that port that would collide
  port=$1
  if command -v ss >/dev/null 2>&1; then
    ss -Htln "sport = :$port" 2>/dev/null | awk '{ print $4 }' | while read -r local; do
      address=$(printf '%s' "${local%:*}" | tr -d '[]')
      case "$address" in
        0.0.0.0|::|'*') echo "$local (all addresses)" ;;
        *) if [ -z "${BIND_ADDRESS:-}" ]; then echo "$local"; else
             case " $BIND_ADDRESS " in *" $address "*) echo "$local" ;; esac
           fi ;;
      esac
    done
  fi
  # Ports Docker publishes (not always visible to ss).
  docker ps --format '{{.Names}} {{.Ports}}' 2>/dev/null | while read -r name ports; do
    printf '%s\n' "$ports" | tr ',' '\n' | while read -r published; do
      case "$published" in
        0.0.0.0:"$port"-\>*|"[::]:$port"-\>*|:::"$port"-\>*) echo "$name: $published" ;;
        *:"$port"-\>*) [ -n "${BIND_ADDRESS:-}" ] || echo "$name: $published" ;;
      esac
    done
  done
}
if [ "$PROXY" = caddy ] && [ "$DRY_RUN" != yes ] && ! { [ $INSTALLED = yes ] && compose ps --status running caddy 2>/dev/null | grep -q caddy; }; then
  # The old server's own published port goes away with it.
  own=$([ ! -f "$OVERRIDE" ] || docker inspect -f '{{.Name}}' "$(server_id)" 2>/dev/null | sed 's,^/,,' || true)
  for port in "$HTTPS_PORT" $( [ "$HTTP_REDIRECT" = no ] || echo "$HTTP_PORT"); do
    busy=$(port_users "$port" | sort -u)
    if [ -n "$own" ] && printf '%s\n' "$busy" | grep -q "^$own: "; then busy=; fi
    [ -n "$busy" ] || continue
    printf '%s\n' "$busy" | sed 's/^/    /' >&2
    [ "$port" = "$HTTPS_PORT" ] || die "Port $port (HTTP → HTTPS redirect) is taken (see above). HTTP_REDIRECT=no leaves it alone."
    die "Port $port is taken on this host (see above), e.g. by a Mindoo gateway. Either
       - BIND_ADDRESS=\"<second IPv4> [<second IPv6>]\": Caddy listens on a second address of this
         server only (Hetzner: Primary IP); the other service must then listen on its own address, or
       - the gateway's Caddy passes this name through: run its install.sh with
         TLS_PASSTHROUGH=\"$SERVER_HOSTNAME=127.0.0.1:8444\", and this one with
         BIND_ADDRESS=127.0.0.1 HTTPS_PORT=8444 HTTP_REDIRECT=no BEHIND_FRONT=yes
       See README-server.md, \"A server on the internet\"."
  done
fi

# --- files ---------------------------------------------------------------------
caddyfile() {
  echo "# Written by install.sh; changes are overwritten on the next run."
  echo "{"
  echo "	email $ADMIN_EMAIL"
  if [ "$HTTP_REDIRECT" = no ]; then echo "	auto_https disable_redirects"
  elif [ "$HTTP_PORT" != 80 ]; then echo "	http_port $HTTP_PORT"; fi
  [ "$HTTPS_PORT" = 443 ] || echo "	https_port $HTTPS_PORT"
  [ -z "${BIND_ADDRESS:-}" ] || echo "	default_bind $BIND_ADDRESS"
  echo "	admin off"
  echo "	servers {"
  echo "		protocols h1 h2"
  echo "	}"
  echo "}"
  echo ""
  echo "$SERVER_HOSTNAME:$HTTPS_PORT {"
  echo "	tls {"
  echo "		issuer acme {"
  [ -z "${ACME_DIRECTORY:-}" ] || echo "			dir $ACME_DIRECTORY"
  [ -z "${ACME_CA_ROOT:-}" ] || echo "			trusted_roots /etc/caddy/acme-ca-root.pem"
  echo "			disable_http_challenge"
  echo "		}"
  echo "	}"
  echo "	header Strict-Transport-Security \"max-age=31536000\""
  echo "	reverse_proxy 127.0.0.1:$SERVER_PORT {"
  echo "		# Events of the live feed go out at once."
  echo "		flush_interval -1"
  echo "	}"
  echo "}"
}
say "Writing settings"
if [ "$DRY_RUN" != yes ]; then
  mkdir -p "$DATA_DIR/server"
  DATA_DIR=$(cd "$DATA_DIR" && pwd)
  IDENTITY="$DATA_DIR/server/server.identity.json"
fi
if [ ! -f server.env ] && [ "$DRY_RUN" != yes ]; then
  cat >server.env <<'EOF'
# More settings of the server, see "Environment Variables" in README-server.md.
# After a change: docker compose up -d
#MINDOODB_CORS_ORIGIN=https://haven.mindoodb.com
#MINDOODB_ADMIN_ALLOWED_IPS=203.0.113.7
EOF
  chmod 600 server.env
  # Another list than the default was only in the old file.
  if [ -f "$OVERRIDE" ]; then
    sed -n 's/^ *\(MINDOODB_[A-Z_]*\): *"\{0,1\}\([^"]*\)"\{0,1\} *$/\1=\2/p' "$OVERRIDE" | grep -v '^MINDOODB_TRUST_PROXY=' >>server.env || true
  fi
fi
SERVER_ENV_FILE=./server.env
COMPOSE_FILE=docker-compose.yml:compose.prod.yml
[ "$PROXY" = none ] || COMPOSE_FILE="$COMPOSE_FILE:compose.https.yml"
[ -z "${COMPOSE_EXTRA_FILES:-}" ] || COMPOSE_FILE="$COMPOSE_FILE:$COMPOSE_EXTRA_FILES"

if [ "$DRY_RUN" = yes ]; then
  for key in $SAVED; do save "$key"; done
  echo "--- .env"; cat "$ENV_FILE"
  if [ "$PROXY" = caddy ]; then caddyfile >"$OUT/Caddyfile"; echo "--- $DATA_DIR/caddy/Caddyfile"; cat "$OUT/Caddyfile"; fi
  say "DNS records"
  printf '%s.  300  IN  A     %s\n' "$SERVER_HOSTNAME" "$SERVER_IPV4"
  [ -z "$SERVER_IPV6" ] || printf '%s.  300  IN  AAAA  %s\n' "$SERVER_HOSTNAME" "$SERVER_IPV6"
  say "Steps"
  echo "  build the image $IMAGE here (version $(version))"
  [ "$PROXY" = none ] || [ "${DNS_CHECK:-}" = skip ] || echo "  check the DNS records until they are right"
  if [ -f "$IDENTITY" ]; then echo "  keep the identity $SERVER_NAME"; else echo "  create the server's identity ($SERVER_NAME) and a system admin"; fi
  echo "  docker compose up -d (COMPOSE_FILE=$COMPOSE_FILE)"
  [ "$PROXY" = none ] || echo "  wait for $(health_url)/health (certificate from Let's Encrypt)"
  echo
  echo "Nothing was changed. Files of this dry run: $OUT"
  exit 0
fi

# The old server stops here, and from now on compose uses the new files.
if [ $INSTALLED = no ] && [ -f "$OVERRIDE" ]; then
  old=$(server_id)
  say "Building the image ($IMAGE); the old server keeps running"
  build_image
  [ -z "$old" ] || compose down
  mv "$OVERRIDE" "docker-compose.override.before-install.yml"
  echo "  $OVERRIDE is docker-compose.override.before-install.yml now; its MINDOODB_* settings are in server.env"
fi
for key in $SAVED; do save "$key"; done
export COMPOSE_FILE DATA_DIR SERVER_UID SERVER_GID SERVER_ENV_FILE SERVER_PORT TRUST_PROXY
[ -z "${CADDY_IMAGE:-}" ] && unset CADDY_IMAGE || export CADDY_IMAGE
echo "  $(pwd)/.env, server.env"
if [ ! -s "$DATA_DIR/.server_unlock" ]; then
  [ ! -f "$IDENTITY" ] || die "$DATA_DIR/.server_unlock is missing: the password of the existing identity"
  (umask 077; head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n' >"$DATA_DIR/.server_unlock")
  echo "  $DATA_DIR/.server_unlock (mode 600, the password of the server's identity)"
fi
if [ "$PROXY" = caddy ]; then
  mkdir -p "$DATA_DIR/caddy/data" "$DATA_DIR/caddy/config"
  caddyfile >"$DATA_DIR/caddy/Caddyfile"
  echo "  $DATA_DIR/caddy/Caddyfile"
fi
if [ "$(id -u)" = 0 ]; then
  chown -R "$SERVER_UID:$SERVER_GID" "$DATA_DIR/server" "$DATA_DIR/.server_unlock"
elif [ "$(id -u)" != "$SERVER_UID" ]; then
  warn "run as root, or make $DATA_DIR/server owned by uid $SERVER_UID (the server's user in the container)"
fi

# --- image, identity -------------------------------------------------------------
if [ -z "${old:-}" ]; then
  say "Building the image ($IMAGE)"
  build_image
fi
if [ ! -f "$IDENTITY" ]; then
  say "Creating the server's identity ($SERVER_NAME)"
  set -- --entrypoint node -e MINDOODB_SKIP_NEXT_STEPS=1 mindoodb dist/node/server/serverinit.js --data-dir /data --name "$SERVER_NAME"
  if [ -n "$SYSTEM_ADMIN_FILE" ] || [ -z "$TTY" ] || [ "${SYSTEM_ADMIN:-}" = none ]; then
    compose run --rm --no-deps -T "$@" --skip-admin </dev/null
  else
    compose run --rm --no-deps "$@" <"$TTY"
  fi
  [ -f "$IDENTITY" ] || die "No identity was created (see above)"
fi
if [ -n "$SYSTEM_ADMIN_FILE" ]; then
  config="$DATA_DIR/server/config.json"
  if grep -qF "$admin_key" "$config" 2>/dev/null; then
    echo "  system admin $admin_name: already in config.json"
  elif [ ! -f "$config" ] || grep -q '<INSERT_SIGNING_PUBLIC_KEY>' "$config"; then
    [ -f "$config" ] || printf '{\n  "capabilities": {\n    "ALL:/system/*": [\n      {\n        "username": "<INSERT_USERNAME>",\n        "publicsignkey": "<INSERT_SIGNING_PUBLIC_KEY>"\n      }\n    ]\n  }\n}\n' >"$config"
    # The key has \n as two characters, as JSON wants it.
    ADMIN_NAME=$admin_name ADMIN_KEY=$admin_key awk '
      function put(line, mark, value,   at) { at = index(line, mark); return at ? substr(line, 1, at - 1) value substr(line, at + length(mark)) : line }
      { print put(put($0, "<INSERT_USERNAME>", ENVIRON["ADMIN_NAME"]), "<INSERT_SIGNING_PUBLIC_KEY>", ENVIRON["ADMIN_KEY"]) }' "$config" >"$config.new"
    cat "$config.new" >"$config"; rm -f "$config.new"
    [ "$(id -u)" != 0 ] || chown "$SERVER_UID:$SERVER_GID" "$config"
    echo "  system admin: $admin_name"
  else
    warn "config.json has other system admins already; add $admin_name there by hand (README-server.md, \"How config.json controls admin access\")"
  fi
fi

# --- DNS -------------------------------------------------------------------------
if [ "$PROXY" = caddy ] && [ "${DNS_CHECK:-}" != skip ]; then
  say "DNS records (enter them at your DNS provider; DNS only, no proxy in between)"
  printf '%s.  300  IN  A     %s\n' "$SERVER_HOSTNAME" "$SERVER_IPV4"
  [ -z "$SERVER_IPV6" ] || printf '%s.  300  IN  AAAA  %s\n' "$SERVER_HOSTNAME" "$SERVER_IPV6"
  if [ -n "$TTY" ]; then
    until dns_check; do
      printf '\nEnter: check again   s: skip and continue   ' >&2
      read -r answer <"$TTY" || answer=s
      case "$answer" in s|S) echo "Skipped; the certificate follows once the records are right"; break ;; esac
    done
  else
    waited=0
    until dns_check; do
      [ "$waited" -lt "${DNS_WAIT:-600}" ] || die "The DNS records are not right (./install.sh dns-check; DNS_CHECK=skip goes on without)"
      sleep 15; waited=$((waited + 15))
    done
  fi
fi

# --- run -------------------------------------------------------------------------
if [ "$PROXY" = caddy ]; then say "Starting the server and Caddy"; else say "Starting the server"; fi
compose up -d --no-build --remove-orphans
# A changed Caddyfile needs a restart; up -d does not see it.
[ "$PROXY" = none ] || compose restart caddy >/dev/null
wait_healthy "${HEALTH_WAIT:-90}" || { compose logs --no-log-prefix --tail 25 mindoodb >&2; die "The server does not get healthy (see above)"; }
if [ "$PROXY" = caddy ]; then
  say "Waiting for $(health_url)/health (certificate from Let's Encrypt)"
  waited=0
  until public_health; do
    if [ "$waited" -ge "${CERT_WAIT:-240}" ]; then
      compose logs --no-log-prefix --tail 15 caddy
      warn "No valid certificate yet; Caddy keeps trying. Check: ./install.sh status"
      break
    fi
    sleep 5; waited=$((waited + 5))
  done
fi

say "Done"
if [ "$PROXY" = caddy ]; then front="Caddy on ${BIND_ADDRESS:-all addresses}, port $HTTPS_PORT"; else front="your proxy → 127.0.0.1:$SERVER_PORT"; fi
cat <<EOF
Server:    $(health_url)  (enter this in Haven)
  identity:  $SERVER_NAME
  data:      $DATA_DIR
  front:     $front
  status:    ./install.sh status, docker compose logs -f mindoodb
  update:    ./install.sh update
  settings:  server.env, then docker compose up -d; $DATA_DIR/server/config.json for system admins
EOF
say "Back up"
cat <<EOF
./install.sh backup writes a copy of everything into $DATA_DIR/backups/.
Keep one on another machine: without the identity and its password this server
cannot be restored. A system admin's identity file belongs on the admin's own
computer, not on the server: copy it, then delete it from $DATA_DIR/server/.
EOF
