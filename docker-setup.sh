#!/usr/bin/env bash
set -euo pipefail

# ---------------------------------------------------------------------------
# MindooDB Server — Interactive Setup
#
# For a laptop, a router (OpenWrt) or a network of your own. For a server on the
# internet, serversetup.sh (hardening) and install.sh (Docker with Caddy and a
# certificate) are the better start.
#
# Run from the repository root:
#   bash docker-setup.sh
#   bash docker-setup.sh --update
#
# The script builds the Docker image, creates the data directory and password
# file, initialises the server identity (with optional system admin creation),
# and writes a `docker-compose.override.yml` for docker compose. Update mode
# rebuilds and refreshes docker-compose.override.yml without touching identity
# files, config, keybag, tenant data, or the password file.
# ---------------------------------------------------------------------------

DOCKER_IMAGE="mindoodb-server"
DOCKERFILE="src/node/server/Dockerfile"
DEFAULT_DATA_DIR="../mindoodb-data"
DEFAULT_BIND_ADDR="0.0.0.0"
DEFAULT_CONTAINER_PORT="1661"
DEFAULT_HOST_PORT="1661"
DEFAULT_CORS_ORIGIN="http://localhost:4173,http://localhost:4174,http://localhost:4175,https://haven.mindoodb.com,https://mindoodb-haven-develop.pages.dev,https://haven-ext.mindoodb.com"
HOST_UID="$(id -u)"
HOST_GID="$(id -g)"
MODE="setup"
MODE_SOURCE="default"
SERVER_PASSWORD=""
SERVER_DATA=""
PASSWORD_FILE=""
IDENTITY_FILE=""
DATA_DIR_ABS=""
SERVER_DATA_ABS=""
PASSWORD_FILE_ABS=""
DATA_MOUNT=""
PASSWORD_MOUNT=""
SELINUX_NOTES=""
HEALTHCHECK_URL=""
FORCE_FLAG=""
ALSO_BIND_LOCALHOST=false
HOST_PORT="$DEFAULT_HOST_PORT"
USE_HOST_NETWORK=false

show_help() {
  cat <<'EOF'
MindooDB Server — Interactive Setup

Usage:
  bash docker-setup.sh
  bash docker-setup.sh --update
  bash docker-setup.sh --help

Modes:
  default     Interactive setup. If an existing server identity is detected,
              the script offers a safe update flow, full overwrite, or abort.
  --update    Safe update flow for an existing deployment. Rebuilds the Docker
              image and rewrites docker-compose.override.yml without touching
              server.identity.json, server.keybag, config.json, tenant data,
              or .server_unlock.

Linux image builds always use Docker host networking so pnpm can resolve
the npm registry (override with MINDOODB_DOCKER_BUILD_NETWORK=default).

The running container is a separate choice, prompted as [b]ridge
(published ports) or [h]ost. Default is host on OpenWrt/GL.iNet and
when the existing override already uses network_mode: host; otherwise
bridge. Set MINDOODB_DOCKER_NETWORK=host|bridge to skip the prompt.
EOF
}

parse_args() {
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --update)
        MODE="update"
        MODE_SOURCE="flag"
        shift
        ;;
      -h|--help)
        show_help
        exit 0
        ;;
      *)
        error "Unknown option: $1"
        echo ""
        show_help
        exit 1
        ;;
    esac
  done
}

# ── helpers ───────────────────────────────────────────────────────────────────

banner() {
  echo ""
  echo "============================================================"
  echo "  $1"
  echo "============================================================"
}

info()  { echo "  ▸ $*"; }
error() { echo "  ✗ $*" >&2; }

to_lower() {
  printf '%s' "$1" | tr '[:upper:]' '[:lower:]'
}

prompt_default() {
  local prompt="$1" default="$2" var_name="$3"
  printf "  %s [%s]: " "$prompt" "$default"
  read -r value
  eval "$var_name=\"\${value:-$default}\""
}

# Pre-flight check for the shape serverinit.ts insists on: a common name and an
# organization, canonical ("cn=server1/o=acme") or abbreviated ("server1/acme").
# serverinit is authoritative and does the actual expansion; catching it here
# only spares the operator a Docker build that ends in a rejected name.
names_common_name_and_org() {
  local name="$1" first last
  [[ "$name" == */* ]] || return 1
  first="${name%%/*}"
  last="${name##*/}"
  [[ -n "$first" && -n "$last" ]] || return 1
  # A segment that carries its own key is kept as it is, so only "cn" fits first
  # and only "o" fits last; a keyless segment gets the right one added.
  [[ "$first" != *=* || "$(to_lower "${first%%=*}")" == "cn" ]] || return 1
  [[ "$last" != *=* || "$(to_lower "${last%%=*}")" == "o" ]] || return 1
  return 0
}

prompt_server_name() {
  local var_name="$1" value
  while true; do
    printf "  Server name (e.g. server1/acme or cn=server1/o=acme): "
    read -r value
    if names_common_name_and_org "$value"; then
      eval "$var_name=\"\$value\""
      return
    fi
    error "Please give a common name and an organization, e.g. server1/acme."
  done
}

prompt_port() {
  local prompt="$1" default="$2" var_name="$3" value
  while true; do
    printf "  %s [%s]: " "$prompt" "$default"
    read -r value
    value="${value:-$default}"
    if [[ "$value" =~ ^[0-9]+$ ]] && (( value >= 1 && value <= 65535 )); then
      eval "$var_name=\"\$value\""
      return
    fi
    error "Please enter a port between 1 and 65535."
  done
}

prompt_yes_no() {
  local prompt="$1" default="$2" var_name="$3" reply normalized
  local default_hint="y/N"
  if [[ "$default" == "y" ]]; then
    default_hint="Y/n"
  fi

  while true; do
    printf "  %s [%s]: " "$prompt" "$default_hint"
    read -r reply
    normalized="${reply:-$default}"
    normalized="$(to_lower "$normalized")"
    case "$normalized" in
      y|yes)
        eval "$var_name=\"true\""
        return
        ;;
      n|no)
        eval "$var_name=\"false\""
        return
        ;;
      *)
        error "Please answer y or n."
        ;;
    esac
  done
}

prompt_password() {
  local prompt="$1" var_name="$2"
  while true; do
    printf "  %s: " "$prompt"
    read -rs password
    echo ""
    if [[ -z "$password" ]]; then
      error "Password cannot be empty."
      continue
    fi
    printf "  Confirm password: "
    read -rs password_confirm
    echo ""
    if [[ "$password" != "$password_confirm" ]]; then
      error "Passwords do not match. Try again."
      continue
    fi
    eval "$var_name=\"\$password\""
    return
  done
}

prompt_choice() {
  local prompt="$1" var_name="$2"
  shift 2
  local choices=("$@")
  local reply normalized
  while true; do
    printf "  %s " "$prompt"
    read -r reply
    normalized="$(to_lower "$reply")"
    for choice in "${choices[@]}"; do
      if [[ "$normalized" == "$choice" ]]; then
        eval "$var_name=\"\$normalized\""
        return
      fi
    done
    error "Please answer one of: ${choices[*]}"
  done
}

set_data_paths() {
  SERVER_DATA="$DATA_DIR/server"
  PASSWORD_FILE="$DATA_DIR/.server_unlock"
  IDENTITY_FILE="$SERVER_DATA/server.identity.json"
}

prepare_mounts() {
  DATA_DIR_ABS="$(cd "$DATA_DIR" && pwd)"
  SERVER_DATA_ABS="$DATA_DIR_ABS/server"
  PASSWORD_FILE_ABS="$DATA_DIR_ABS/.server_unlock"

  DATA_MOUNT="$SERVER_DATA_ABS:/data"
  PASSWORD_MOUNT="$PASSWORD_FILE_ABS:/run/secrets/server_unlock:ro"
  SELINUX_NOTES=""
  if { command -v selinuxenabled &>/dev/null && selinuxenabled; } \
    || { command -v getenforce &>/dev/null && [[ "$(getenforce 2>/dev/null)" != "Disabled" ]]; }; then
    DATA_MOUNT="${DATA_MOUNT}:Z"
    PASSWORD_MOUNT="${PASSWORD_MOUNT},Z"
    SELINUX_NOTES=" (SELinux relabeling enabled)"
  fi
}

is_openwrt() {
  [[ -f /etc/openwrt_release ]] || grep -qi '^ID=openwrt' /etc/os-release 2>/dev/null
}

override_uses_host_network() {
  [[ -f docker-compose.override.yml ]] \
    && grep -qE '^[[:space:]]*network_mode:[[:space:]]*['\''"]?host['\''"]?' docker-compose.override.yml
}

# Bridge (published ports) is the usual VPS/laptop setup. Host networking is
# required on OpenWrt/GL.iNet, where fw4/nftables cannot hairpin Docker DNAT
# (curl localhost gets Connection reset; Portainer on these boxes uses --net=host).
default_runtime_network() {
  local mode="${MINDOODB_DOCKER_NETWORK:-}"
  case "$mode" in
    host) printf '%s\n' host; return ;;
    bridge) printf '%s\n' bridge; return ;;
  esac
  if override_uses_host_network || is_openwrt; then
    printf '%s\n' host
  else
    printf '%s\n' bridge
  fi
}

prompt_runtime_network() {
  local default_mode reply hint default_reply
  default_mode="$(default_runtime_network)"
  if [[ -n "${MINDOODB_DOCKER_NETWORK:-}" ]]; then
    if [[ "$default_mode" == "host" ]]; then
      USE_HOST_NETWORK=true
    else
      USE_HOST_NETWORK=false
    fi
    info "Docker runtime network from MINDOODB_DOCKER_NETWORK: $default_mode"
    return
  fi

  if [[ "$default_mode" == "host" ]]; then
    hint="b/H"
    default_reply="h"
  else
    hint="B/h"
    default_reply="b"
  fi

  echo ""
  info "Bridge publishes host:container ports (typical VPS or laptop)."
  info "Host shares the host network stack (needed on OpenWrt when published ports reset)."
  while true; do
    printf "  Docker network [b]ridge / [h]ost [%s]: " "$hint"
    read -r reply
    reply="$(to_lower "${reply:-$default_reply}")"
    case "$reply" in
      b|bridge)
        USE_HOST_NETWORK=false
        return
        ;;
      h|host)
        USE_HOST_NETWORK=true
        return
        ;;
      *)
        error "Please answer b or h."
        ;;
    esac
  done
}

prepare_ports() {
  PORT_LINES=("      - \"${BIND_ADDR}:${HOST_PORT}:${DEFAULT_CONTAINER_PORT}\"")
  HEALTHCHECK_URL="http://${BIND_ADDR}:${HOST_PORT}/health"
  if [[ "$BIND_ADDR" == "0.0.0.0" || "$USE_HOST_NETWORK" == "true" ]]; then
    HEALTHCHECK_URL="http://localhost:${HOST_PORT}/health"
  fi
  if $ALSO_BIND_LOCALHOST; then
    PORT_LINES=("      - \"127.0.0.1:${HOST_PORT}:${DEFAULT_CONTAINER_PORT}\"" "${PORT_LINES[@]}")
    HEALTHCHECK_URL="http://localhost:${HOST_PORT}/health"
  fi
}

write_override_file() {
  banner "Writing docker-compose.override.yml"
  prepare_ports
  local backup_file=""
  if [[ -f docker-compose.override.yml ]]; then
    local timestamp
    timestamp="$(date +"%Y%m%d-%H%M%S")"
    backup_file="docker-compose.override.${timestamp}.yml"
    cp -p docker-compose.override.yml "$backup_file"
    info "Backed up existing docker-compose.override.yml to $backup_file"
  fi
  {
    echo "# Generated by docker-setup.sh — customises uid/gid, bind mounts, and ports."
    echo "# docker compose merges this with docker-compose.yml automatically."
    echo "services:"
    echo "  mindoodb:"
    echo "    user: \"${HOST_UID}:${HOST_GID}\""
    echo "    environment:"
    echo "      MINDOODB_CORS_ORIGIN: \"${DEFAULT_CORS_ORIGIN}\""
    echo "      # Uncomment when a proxy, load balancer, or CDN fronts this server."
    echo "      # Rate limits and the /system/* IP allowlist key on the client address;"
    echo "      # without this every proxied user shares the proxy's address, so one busy"
    echo "      # client spends everyone's budget. The value is how many proxies are in"
    echo "      # front: 1 behind Cloudflare alone, 2 when nginx also fronts the origin."
    echo "      # Avoid \"true\" — it trusts the whole X-Forwarded-For chain, which a"
    echo "      # client can forge to get a fresh budget per request."
    echo "      # MINDOODB_TRUST_PROXY: \"1\""
    echo "    volumes:"
    echo "      - \"${DATA_MOUNT}\""
    echo "      - \"${PASSWORD_MOUNT}\""
    if $USE_HOST_NETWORK; then
      echo "    # Host network: the process binds HOST_PORT on the host stack."
      echo "    # Compose ignores `ports:` in this mode (OpenWrt cannot hairpin DNAT)."
      echo "    command: [\"--port\", \"${HOST_PORT}\"]"
      echo "    network_mode: host"
    else
      echo "    ports:"
      printf '%s\n' "${PORT_LINES[@]}"
    fi
  } > docker-compose.override.yml

  info "Override written to docker-compose.override.yml"
  if $USE_HOST_NETWORK; then
    info "Runtime network is host (same pattern as Portainer on OpenWrt). Published bridge ports are not used."
  fi
  if [[ -n "$backup_file" ]]; then
    info "The previous docker-compose.override.yml was overwritten."
    info "Review $backup_file and merge any custom changes (for example environment variables or command flags) back into docker-compose.override.yml if needed."
  fi
}

write_password_file() {
  banner "Creating data directory"

  mkdir -p "$SERVER_DATA"
  info "Created $SERVER_DATA"

  printf '%s' "$SERVER_PASSWORD" > "$PASSWORD_FILE"
  chmod 600 "$PASSWORD_FILE"
  info "Password written to $PASSWORD_FILE (mode 600)"
}

build_docker_image() {
  banner "Building Docker image"
  local -a build_cmd=(docker build -f "$DOCKERFILE" -t "$DOCKER_IMAGE")
  local mode="${MINDOODB_DOCKER_BUILD_NETWORK:-}"
  # Docker's default bridge DNS often fails on OpenWrt and similar router/NAS
  # hosts (getaddrinfo EAI_AGAIN registry.npmjs.org). Host networking during RUN
  # steps uses the host resolver. Runtime networking is a separate prompt.
  # Set MINDOODB_DOCKER_BUILD_NETWORK=default to keep the isolated default network.
  if [[ "$mode" != "default" && ( "$mode" == "host" || "$(uname -s)" == "Linux" ) ]]; then
    info "Using Docker host network for the image build (avoids bridge DNS failures on OpenWrt and similar hosts)."
    build_cmd+=(--network host)
  fi
  "${build_cmd[@]}" .
  info "Image $DOCKER_IMAGE built successfully."
}

run_server_init() {
  banner "Initialising server identity"

  info "The server password is read from the mounted file."
  info "You will be prompted to create a system admin interactively."
  echo ""

  docker run --rm -it \
    --user "${HOST_UID}:${HOST_GID}" \
    -v "$DATA_MOUNT" \
    -v "$PASSWORD_MOUNT" \
    -e MINDOODB_SERVER_PASSWORD_FILE=/run/secrets/server_unlock \
    -e MINDOODB_SKIP_NEXT_STEPS=1 \
    --entrypoint node \
    "$DOCKER_IMAGE" dist/node/server/serverinit.js --data-dir /data --name "$SERVER_NAME" $FORCE_FLAG
}

print_summary() {
  local heading="$1"
  local start_command="$2"
  banner "$heading"

  echo ""
  info "Server name:       ${SERVER_NAME:-unchanged}"
  info "Data directory:    $DATA_DIR/server"
  if [[ -n "${SERVER_PASSWORD:-}" ]]; then
    info "Password file:     $PASSWORD_FILE"
  else
    info "Password file:     $PASSWORD_FILE (preserved)"
  fi
  if $USE_HOST_NETWORK; then
    info "Docker network:    host (process binds 0.0.0.0:$HOST_PORT on the host)"
  elif $ALSO_BIND_LOCALHOST; then
    info "Bind addresses:    127.0.0.1:$HOST_PORT, $BIND_ADDR:$HOST_PORT"
  else
    info "Bind address:      $BIND_ADDR:$HOST_PORT"
  fi
  info "Container port:    $DEFAULT_CONTAINER_PORT"
  info "Docker image:      $DOCKER_IMAGE"
  info "Runtime user:      ${HOST_UID}:${HOST_GID}"
  info "Override file:     docker-compose.override.yml"
  echo ""
  echo "  Next steps:"
  echo ""
  echo "    # Start or restart the server"
  echo "    ${start_command}"
  echo ""
  echo "    # Check health"
  echo "    curl ${HEALTHCHECK_URL}"
  echo ""
  echo "    # View logs"
  echo "    docker compose logs -f"
  echo ""
  echo "    # Stop the server"
  echo "    docker compose down"
  echo ""
}

run_setup_mode() {
  FORCE_FLAG=""
  prompt_password "Server unlock password" SERVER_PASSWORD

  echo ""
  info "Server name:    $SERVER_NAME"
  info "Data directory: $DATA_DIR"
  if $USE_HOST_NETWORK; then
    info "Docker network: host (listen 0.0.0.0:$HOST_PORT)"
  elif $ALSO_BIND_LOCALHOST; then
    info "Bind addresses: 127.0.0.1:$HOST_PORT, $BIND_ADDR:$HOST_PORT"
  else
    info "Bind address:   $BIND_ADDR:$HOST_PORT"
  fi
  info "Container port: $DEFAULT_CONTAINER_PORT"
  echo ""

  write_password_file
  prepare_mounts
  info "Container runtime user will be ${HOST_UID}:${HOST_GID}${SELINUX_NOTES}"
  build_docker_image
  run_server_init
  write_override_file

  if [[ -f .env ]]; then
    rm -f .env
    info "Removed stale .env from earlier setup runs"
  fi

  print_summary "Setup complete" "docker compose up -d"
}

run_update_mode() {
  if [[ ! -f "$IDENTITY_FILE" ]]; then
    error "No existing server identity found at $IDENTITY_FILE."
    error "Run bash docker-setup.sh first, or choose a data directory that already contains a server."
    exit 1
  fi
  if [[ ! -f "$PASSWORD_FILE" ]]; then
    error "Missing existing password file at $PASSWORD_FILE."
    error "Safe update mode preserves the existing password file and requires it to already be present."
    exit 1
  fi

  echo ""
  info "Safe update mode selected."
  info "Existing identity, keybag, config, tenant data, and password file will be preserved."
  info "Data directory: $DATA_DIR"
  if $USE_HOST_NETWORK; then
    info "Docker network: host (listen 0.0.0.0:$HOST_PORT)"
  elif $ALSO_BIND_LOCALHOST; then
    info "Bind addresses: 127.0.0.1:$HOST_PORT, $BIND_ADDR:$HOST_PORT"
  else
    info "Bind address:   $BIND_ADDR:$HOST_PORT"
  fi
  info "Container port: $DEFAULT_CONTAINER_PORT"
  echo ""

  mkdir -p "$SERVER_DATA"
  prepare_mounts
  info "Container runtime user will be ${HOST_UID}:${HOST_GID}${SELINUX_NOTES}"
  build_docker_image
  write_override_file
  print_summary "Update ready" "docker compose up -d --build"
}

# ── preflight ─────────────────────────────────────────────────────────────────

parse_args "$@"
banner "MindooDB Server — Interactive Setup"

if ! command -v docker &>/dev/null; then
  error "Docker is not installed or not in PATH."
  error "Install Docker first: https://docs.docker.com/get-docker/"
  exit 1
fi
info "Docker found: $(docker --version)"
if [[ -f .env ]] && grep -q '^COMPOSE_FILE=.*compose\.prod\.yml' .env; then
  error "This server was set up with install.sh. Run ./install.sh to change it, ./install.sh update to update it."
  exit 1
fi

if [[ ! -f "$DOCKERFILE" ]]; then
  error "Cannot find $DOCKERFILE — run this script from the MindooDB repository root."
  exit 1
fi

# ── prompts ───────────────────────────────────────────────────────────────────

banner "Configuration"

prompt_default "Data directory" "$DEFAULT_DATA_DIR" DATA_DIR
set_data_paths

if [[ "$MODE" == "update" ]]; then
  SERVER_NAME="unchanged"
elif [[ -f "$IDENTITY_FILE" ]]; then
  echo ""
  printf "  Server identity already exists at %s.\n" "$IDENTITY_FILE"
  printf "  Choose action: [u]pdate safely / [o]verwrite identity / [a]bort: "
  read -r action
  case "$(to_lower "$action")" in
    u)
      MODE="update"
      SERVER_NAME="unchanged"
      ;;
    o)
      FORCE_FLAG="--force"
      ;;
    ""|a)
      info "Aborted. Existing identity kept."
      exit 0
      ;;
    *)
      error "Please answer u, o, or a."
      exit 1
      ;;
  esac
fi

if [[ "$MODE" != "update" ]]; then
  prompt_server_name SERVER_NAME
fi

prompt_runtime_network
if $USE_HOST_NETWORK; then
  prompt_port "Listen port" "$DEFAULT_HOST_PORT" HOST_PORT
  BIND_ADDR="0.0.0.0"
  ALSO_BIND_LOCALHOST=false
else
  prompt_default "Bind address (0.0.0.0 = all interfaces)" "$DEFAULT_BIND_ADDR" BIND_ADDR
  prompt_port "Host port" "$DEFAULT_HOST_PORT" HOST_PORT
  if [[ "$BIND_ADDR" != "0.0.0.0" && "$BIND_ADDR" != "127.0.0.1" ]]; then
    prompt_yes_no "Also bind localhost (127.0.0.1) for local health checks?" "n" ALSO_BIND_LOCALHOST
  fi
fi

if [[ "$MODE" == "update" ]]; then
  run_update_mode
else
  run_setup_mode
fi
