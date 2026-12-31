#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
HOSTS_FILE="$SCRIPT_DIR/hosts.conf"
SSH_KEY="$HOME/.ssh/oci-key"         # VM access key
BASTION_KEY="$HOME/.ssh/bastion-key" # Bastion session key
REMOTE_USER="ubuntu"
SESSION_TTL=1800  # 30 minutes

# Load hosts
if [[ ! -f "$HOSTS_FILE" ]]; then
  echo "Error: $HOSTS_FILE not found" >&2
  exit 1
fi
source "$HOSTS_FILE"

BASTION_HOST=""
require_oci() {
  : "${BASTION_OCID:?BASTION_OCID not set in hosts.conf}"
  : "${OCI_REGION:?OCI_REGION not set in hosts.conf}"
  : "${OZEN_IP:?OZEN_IP not set in hosts.conf}"
  : "${PARTZOOF_IP:?PARTZOOF_IP not set in hosts.conf}"
  BASTION_HOST="host.bastion.${OCI_REGION}.oci.oraclecloud.com"
}

SESSIONS=()
SESSION_ID=""
TUNNEL_PID=""
TUNNEL_PORT=""

cleanup() {
  if [[ -n "$TUNNEL_PID" ]]; then
    kill "$TUNNEL_PID" 2>/dev/null || true
    TUNNEL_PID=""
  fi
  if [[ ${#SESSIONS[@]} -gt 0 ]]; then
    for session in "${SESSIONS[@]}"; do
      echo "  Deleting bastion session $session..." >&2
      "$SCRIPT_DIR/oci_create_session.py" delete "$session" || true
    done
    SESSIONS=()
  fi
}
trap cleanup EXIT

# Sets SESSION_ID to the new active session OCID (avoids subshell so SESSIONS array is updated)
create_session() {
  local target_ip=$1
  local label=$2

  echo "  Creating bastion session for $label ($target_ip)..." >&2

  SESSION_ID=$("$SCRIPT_DIR/oci_create_session.py" create "$BASTION_OCID" "$target_ip" "$label") \
    || { echo "Error: OCI session create failed" >&2; exit 1; }

  if [[ -z "$SESSION_ID" ]]; then
    echo "Error: empty session OCID returned" >&2
    exit 1
  fi

  SESSIONS+=("$SESSION_ID")
  echo "  Session OCID: $SESSION_ID" >&2

  echo "  Waiting for session to become ACTIVE..." >&2
  local state attempts=0
  while true; do
    sleep 5
    state=$("$SCRIPT_DIR/oci_create_session.py" get "$SESSION_ID")
    if [[ "$state" == "ACTIVE" ]]; then
      sleep 10  # give OCI time to provision the SSH endpoint
      break
    fi
    attempts=$((attempts + 1))
    if [[ $attempts -ge 24 ]]; then
      echo "Error: session did not become ACTIVE in time (state: $state)" >&2
      exit 1
    fi
  done
}

# Open a local SSH tunnel through the bastion to the target VM.
# Sets TUNNEL_PORT to the local port.
open_tunnel() {
  local session_ocid=$1
  local target_ip=$2

  # Pick a random free port
  TUNNEL_PORT=$(python3 -c 'import socket; s=socket.socket(); s.bind(("",0)); print(s.getsockname()[1]); s.close()')

  echo "  Opening tunnel on localhost:$TUNNEL_PORT -> $target_ip:22..." >&2
  ssh \
    -i "$BASTION_KEY" \
    -o StrictHostKeyChecking=no \
    -o IdentitiesOnly=yes \
    -o ExitOnForwardFailure=yes \
    -N -f \
    -L "${TUNNEL_PORT}:${target_ip}:22" \
    "${session_ocid}@${BASTION_HOST}"

  TUNNEL_PID=$(pgrep -n -f "ssh.*${TUNNEL_PORT}:${target_ip}:22")

  # Wait for tunnel to be ready
  local i=0
  while ! ssh -i "$SSH_KEY" -o StrictHostKeyChecking=no -o BatchMode=yes \
      -o ConnectTimeout=3 -p "$TUNNEL_PORT" "$REMOTE_USER@localhost" true 2>/dev/null; do
    sleep 1
    i=$((i+1))
    if [[ $i -ge 15 ]]; then
      echo "Error: tunnel did not become ready" >&2
      exit 1
    fi
  done
  echo "  Tunnel ready." >&2
}

close_tunnel() {
  if [[ -n "$TUNNEL_PID" ]]; then
    kill "$TUNNEL_PID" 2>/dev/null || true
    TUNNEL_PID=""
  fi
}

ssh_vm() {
  ssh \
    -i "$SSH_KEY" \
    -o StrictHostKeyChecking=no \
    -o BatchMode=yes \
    -p "$TUNNEL_PORT" \
    "$REMOTE_USER@localhost" "$@"
}


TARGET="${1:-}"

# The second site on the OCI Micro: ozen, boris, kis and meitar behind Caddy (see oci/docker-compose.yml, CLUSTER.md).
# Needs the Micro's WireGuard tunnel to the Partzoof cluster.
deploy_oci() {
  echo "==> Deploying the second site..."
  create_session "$OZEN_IP" "oci"
  open_tunnel "$SESSION_ID" "$OZEN_IP"

  # boris/.env is michaelserv's signing key: it stays off the Micro, which makes its own.
  tar -czf - -C "$SCRIPT_DIR" \
    --exclude=node_modules \
    --exclude='.git' \
    --exclude=boris/.env \
    ozen boris kis meitar oci \
    | ssh \
      -i "$SSH_KEY" \
      -o StrictHostKeyChecking=no \
      -p "$TUNNEL_PORT" \
      "$REMOTE_USER@localhost" \
      "rm -rf ~/shtoot && mkdir ~/shtoot && tar -xzf - -C ~/shtoot"
  ssh_vm 'set -e
    # Building needs more than the Micro'"'"'s 1 GB.
    if [ ! -f /swapfile ]; then
      sudo fallocate -l 2G /swapfile && sudo chmod 600 /swapfile && sudo mkswap /swapfile >/dev/null
      echo "/swapfile none swap sw 0 0" | sudo tee -a /etc/fstab >/dev/null
    fi
    sudo swapon --show | grep -q /swapfile || sudo swapon /swapfile
    # boris'"'"'s signing key, made here once and never copied off the Micro (see oci/docker-compose.yml).
    if [ ! -f ~/boris-signing.env ]; then
      (umask 077 && echo "BORIS_SIGNING_KEY=$(openssl genpkey -algorithm ed25519 | grep -v -- ----- | tr -d "\n")" > ~/boris-signing.env)
    fi
    cp ~/boris-signing.env ~/shtoot/oci/boris.env
    # The single-service deploys from before the move, stopped since 2026-12-16.
    for d in ozen meitar; do
      if [ -d ~/$d ]; then (cd ~/$d && sudo docker compose down --rmi local) && rm -rf ~/$d; fi
    done
    cd ~/shtoot/oci
    # One at a time, to fit in memory.
    for s in ozen boris kis meitar; do sudo docker compose build -q $s; done
    sudo docker compose up -d
    # The Caddyfile was re-copied: the running Caddy would keep the old one.
    sudo docker compose restart caddy
    sudo docker compose ps --format "{{.Service}} {{.Status}}"'

  close_tunnel
  echo "==> Second site deployed."
}

# A node of the Partzoof cluster (see CLUSTER.md): node 1 on michaelserv, 2 on partzoof, 3 on partzoof2. Needs the
# host's WireGuard tunnel (10.66.0.<node>).
deploy_partzoof_node() {
  local node=$1 ip
  case "$node" in
    1) deploy_michaelserv_node; return ;;
    2) ip="$PARTZOOF_IP" ;;
    3) ip="${PARTZOOF2_IP:?PARTZOOF2_IP not set in hosts.conf}" ;;
    *) echo "Usage: $0 partzoof-node <1|2|3>" >&2; exit 1 ;;
  esac
  echo "==> Deploying Partzoof node $node..."
  create_session "$ip" "partzoof-node-$node"
  open_tunnel "$SESSION_ID" "$ip"

  ssh_vm "mkdir -p ~/partzoof-node"
  scp -i "$SSH_KEY" -o StrictHostKeyChecking=no -P "$TUNNEL_PORT" \
    "$SCRIPT_DIR/partzoof/cluster.yml" "$REMOTE_USER@localhost:~/partzoof-node/cluster.yml"
  # Kafka listens on the tunnel's IP, so Docker starts after the tunnel at boot.
  ssh_vm "printf 'PARTZOOF_NODE_ID=$node\nPARTZOOF_NODE_IP=10.66.0.$node\nPARTZOOF_HEAP=-Xms512m -Xmx2g\n' > ~/partzoof-node/.env \
    && sudo mkdir -p /etc/systemd/system/docker.service.d \
    && printf '[Unit]\nAfter=wg-quick@wg0.service\nWants=wg-quick@wg0.service\n' | sudo tee /etc/systemd/system/docker.service.d/wireguard.conf >/dev/null \
    && sudo systemctl daemon-reload \
    && cd ~/partzoof-node && sudo docker compose -f cluster.yml up -d kafka"

  close_tunnel
  echo "==> Partzoof node $node deployed."
}

require_michaelserv() {
  : "${MICHAELSERV_SSH:?MICHAELSERV_SSH not set in hosts.conf}"
  : "${MICHAELSERV_PORT:?MICHAELSERV_PORT not set in hosts.conf}"
  : "${MICHAELSERV_KEY:?MICHAELSERV_KEY not set in hosts.conf}"
}

# One SSH connection per deploy: the box requires an authenticator code per login.
ssh_michaelserv() {
  ssh -p "$MICHAELSERV_PORT" -i "$MICHAELSERV_KEY" "$MICHAELSERV_SSH" "$@"
}

# The code michaelserv runs. boris/.env (the session signing key) travels with boris/.
MICHAELSERV_DIRS="ozen meitar partzoof boris ayin kis michaelserv"
tar_michaelserv() {
  tar -czf - -C "$SCRIPT_DIR" --exclude=node_modules --exclude='.git' $MICHAELSERV_DIRS
}
UNPACK_MICHAELSERV="cd ~/shtoot && rm -rf $MICHAELSERV_DIRS && tar -xzf - -C ~/shtoot"

# Before the move, the old Kafka still holds every event: the services must not start on the cluster.
NOT_BEFORE_MOVE='if docker ps --format "{{.Names}}" | grep -qx michaelserv-kafka-1; then
    echo "The old Kafka is still here: run ./deploy.sh move first (CLUSTER.md step 5)." >&2; exit 1; fi'

# michaelserv: ozen + meitar + boris + ayin + kis + Caddy (see michaelserv/docker-compose.yml).
deploy_michaelserv() {
  require_michaelserv
  echo "==> Deploying michaelserv..."
  # Caddy is restarted because the Caddyfile is re-copied: the running container would keep the old file.
  tar_michaelserv | ssh_michaelserv "set -e; $NOT_BEFORE_MOVE
    mkdir -p ~/shtoot && $UNPACK_MICHAELSERV
    cd ~/shtoot/michaelserv && docker compose up -d --build && docker compose restart caddy"
  echo "==> michaelserv deployed."
}

# Kafka node 1 on michaelserv, in ~/partzoof-node like nodes 2 and 3. Creates the topic once all three are up: it's
# empty until the move copies the events in.
deploy_michaelserv_node() {
  require_michaelserv
  echo "==> Deploying Partzoof node 1..."
  tar -czf - -C "$SCRIPT_DIR/partzoof" cluster.yml | ssh_michaelserv 'set -e
    mkdir -p ~/partzoof-node && cd ~/partzoof-node && tar -xzf -
    printf "PARTZOOF_NODE_ID=1\nPARTZOOF_NODE_IP=10.66.0.1\n" > .env
    docker compose -f cluster.yml up -d kafka
    k() { docker compose -f cluster.yml exec -T kafka "$@" </dev/null 2>/dev/null; }
    for i in $(seq 1 30); do
      [ "$(k kafka-broker-api-versions --bootstrap-server 10.66.0.1:9092 | grep -c "(id: ")" = 3 ] && break; sleep 3
    done
    echo "brokers: $(k kafka-broker-api-versions --bootstrap-server 10.66.0.1:9092 | grep -o "^10.66.0.[0-9]*" | sort | tr "\n" " ")"
    docker compose -f cluster.yml run --rm create-topic </dev/null 2>&1 | grep -v "^ Container\|^$" || true
    k kafka-topics --bootstrap-server 10.66.0.1:9092 --describe --topic shtootapp-events | grep -o "Leader: .*"
    echo "events: $(k kafka-get-offsets --bootstrap-server 10.66.0.1:9092 --topic shtootapp-events | cut -d: -f3)"
    # The services reach the cluster from their compose network, through this host.
    echo "from a container: $(docker run --rm --network michaelserv_default alpine nc -z -w 3 10.66.0.1 9092 && echo node 1 reachable || echo node 1 NOT reachable)"'
  echo "==> Partzoof node 1 deployed."
}

# The move to the cluster (CLUSTER.md step 5), once, after `./deploy.sh partzoof-node 1`. Builds first, while Shtoot
# still runs; then stops the services, copies every event from the old Kafka to the cluster and checks each one, and
# starts the services on the cluster. If the copy fails, the services start again on the old Kafka, as they were.
# The old Kafka and ZooKeeper are stopped but kept, as the rollback: ZooKeeper's state is in the container's anonymous
# volumes, so removing the container would leave the old Kafka unable to start.
deploy_move() {
  require_michaelserv
  echo "==> Moving michaelserv to the cluster..."
  tar_michaelserv | ssh_michaelserv "set -e
    docker ps --format '{{.Names}}' | grep -qx michaelserv-kafka-1 || { echo 'No old Kafka running: nothing to move.' >&2; exit 1; }
    end=\$(cd ~/partzoof-node && docker compose -f cluster.yml exec -T kafka kafka-get-offsets --bootstrap-server 10.66.0.1:9092 --topic shtootapp-events </dev/null 2>/dev/null | cut -d: -f3)
    [ \"\$end\" = 0 ] || { echo \"The cluster's topic isn't there or isn't empty (\${end:-missing}): run ./deploy.sh partzoof-node 1.\" >&2; exit 1; }
    mkdir -p ~/shtoot && $UNPACK_MICHAELSERV
    cd ~/shtoot/michaelserv
    docker compose build -q
    copy() { docker run --rm --user \$(id -u):\$(id -g) -e HOME=/tmp --network michaelserv_default \\
      -v ~/shtoot/partzoof/copy:/copy -w /copy node:20-alpine \"\$@\"; }
    copy npm ci --silent --no-audit --no-fund
    echo '==> Stopping the services: Shtoot is down until they start again.'
    docker compose stop ozen meitar boris kis ayin
    if ! copy node copy-events.mjs kafka:29092 \$(grep ^PARTZOOF_BROKERS= .env | cut -d= -f2); then
      echo '==> The copy failed: starting the services again on the old Kafka.' >&2
      docker start ozen meitar boris kis ayin >/dev/null; exit 1
    fi
    docker compose up -d
    docker stop michaelserv-kafka-1 michaelserv-zookeeper-1 >/dev/null
    docker compose restart caddy
    docker compose ps --format '{{.Service}} {{.Status}}'"
  echo "==> Moved. Then remove deploy_move and NOT_BEFORE_MOVE from deploy.sh."
}

case "$TARGET" in
  oci)         require_oci && deploy_oci ;;
  partzoof-node) if [[ "${2:-}" != 1 ]]; then require_oci; fi; deploy_partzoof_node "${2:-}" ;;
  michaelserv) deploy_michaelserv ;;
  move)        deploy_move ;;
  *)
    echo "Usage: $0 [michaelserv|oci|partzoof-node <1|2|3>|move]"
    exit 1
    ;;
esac
