#!/usr/bin/env bash
# Attacks on the settlement path (agents/test/attacks.ts) on a fresh local chain against the
# HSP stand-in, in receipt mode.
#   PORT=8545 HSP_PORT=4900 bash agents/scripts/attacks-local.sh
set -u
cd "$(dirname "$0")/../.."
PORT="${PORT:-8545}"
HSP_PORT="${HSP_PORT:-4900}"
RPC="http://127.0.0.1:$PORT"
anvil --silent --port "$PORT" &
ANVIL=$!
trap 'kill $ANVIL $FAKE 2>/dev/null' EXIT
sleep 2
DEPLOYER_KEY=$(cast wallet private-key --mnemonic "test test test test test test test test test test test junk" --mnemonic-index 0) \
  DEPLOY_OUT=deployments/31337-rail.json forge script contracts/script/Deploy.s.sol --rpc-url "$RPC" --broadcast >/dev/null || exit 1
cd agents
export TABULA_DEPLOYMENT=../deployments/31337-rail.json TABULA_CHAIN=local TABULA_RPC="$RPC"
FAKE_HSP_PORT="$HSP_PORT" FAKE_HSP_FEE=41 node test/fake-hsp.ts &
FAKE=$!
sleep 2
TABULA_SETTLE=receipt TABULA_HSP_CONFIRM=auto TABULA_HSP_POLL_MS=200 HSP_MCP_URL="http://127.0.0.1:$HSP_PORT/" node test/attacks.ts
