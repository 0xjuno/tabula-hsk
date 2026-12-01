#!/usr/bin/env bash
# HSP rail end to end against the fake HSP MCP server on a fresh local chain.
#   FAKE_HSP_FEE=<raw units>  fee the fake adds on top of each leg (gas_fee_advanced = false)
#   FAKE_HSP_TAMPER=to|value  the fake gateway lies in prepare_payment (recipient or amount)
#   EXPECT=fail               the payment agent must refuse to sign instead of the run passing
#   PORT=8545 HSP_PORT=4900   local ports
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
export TABULA_DEPLOYMENT=../deployments/31337-rail.json
TABULA_CHAIN=local TABULA_RPC="$RPC" FAKE_HSP_PORT="$HSP_PORT" node test/fake-hsp.ts &
FAKE=$!
sleep 2
TABULA_CHAIN=local TABULA_RPC="$RPC" TABULA_RAIL=hsp TABULA_HSP_CONFIRM=auto HSP_MCP_URL="http://127.0.0.1:$HSP_PORT/" \
  TABULA_SKIP_OVERDUE=1 node src/demo.ts > /tmp/hsp-rail.log 2>&1
CODE=$?
grep -E 'checks:|refus|over the cap|HSP tabula|FAILED|NO  ' /tmp/hsp-rail.log | head -20
if [ "${EXPECT:-pass}" = "fail" ]; then
  grep -qE 'TermsRefused.*(refusing to sign HSP payment|fee [0-9]+ on top of (leg [0-9]+|purchase) is over the cap)' /tmp/hsp-rail.log && { echo "refused as expected"; exit 0; }
  echo "expected a refusal"; exit 1
fi
exit $CODE
