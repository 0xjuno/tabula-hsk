// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Script, console2} from "forge-std/Script.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {TabulaLedger} from "../src/TabulaLedger.sol";
import {IKycSBT} from "../src/interfaces/IKycSBT.sol";
import {MockKycSBT} from "../src/mocks/MockKycSBT.sol";
import {MockUSDC} from "../src/mocks/MockUSDC.sol";

/// Deploys the ledger. Env:
///   DEPLOYER_KEY             required
///   KYC_SBT                  official KYC SBT address; when unset a MockKycSBT is deployed
///   SETTLEMENT_TOKEN         settlement token (HSP USDC); when unset a MockUSDC is deployed
///   CYCLE_SECONDS            default 120 (demo); production would be 86400
///   PAYMENT_WINDOW_SECONDS   default 90 (demo)
///   LIMIT_UNIT               token units per limit dollar, default 1e6 (6 decimals)
///   DEPLOY_OUT               output file, default deployments/<chainid>.json
contract Deploy is Script {
    function run() external {
        uint256 pk = vm.envUint("DEPLOYER_KEY");
        address kycAddr = vm.envOr("KYC_SBT", address(0));
        address tokenAddr = vm.envOr("SETTLEMENT_TOKEN", address(0));
        uint64 cycle = uint64(vm.envOr("CYCLE_SECONDS", uint256(120)));
        uint64 window = uint64(vm.envOr("PAYMENT_WINDOW_SECONDS", uint256(90)));
        uint256 unit = vm.envOr("LIMIT_UNIT", uint256(1e6));
        string memory out =
            vm.envOr("DEPLOY_OUT", string.concat("deployments/", vm.toString(block.chainid), ".json"));

        bool mockKyc = kycAddr == address(0);
        bool mockToken = tokenAddr == address(0);

        vm.startBroadcast(pk);
        if (mockKyc) kycAddr = address(new MockKycSBT());
        if (mockToken) tokenAddr = address(new MockUSDC());
        TabulaLedger ledger = new TabulaLedger(
            IERC20(tokenAddr), IKycSBT(kycAddr), cycle, window, [100 * unit, 250 * unit, 500 * unit, 1000 * unit]
        );
        vm.stopBroadcast();

        vm.createDir("deployments", true);
        string memory j = "deploy";
        vm.serializeUint(j, "chainId", block.chainid);
        vm.serializeUint(j, "deployBlock", block.number);
        vm.serializeAddress(j, "deployer", vm.addr(pk));
        vm.serializeAddress(j, "kycSbt", kycAddr);
        vm.serializeBool(j, "kycSbtIsMock", mockKyc);
        vm.serializeAddress(j, "token", tokenAddr);
        vm.serializeBool(j, "tokenIsMock", mockToken);
        vm.serializeUint(j, "cycleSeconds", cycle);
        vm.serializeUint(j, "paymentWindowSeconds", window);
        vm.serializeUint(j, "limitUnit", unit);
        vm.serializeUint(j, "genesis", ledger.genesis());
        string memory json = vm.serializeAddress(j, "ledger", address(ledger));
        vm.writeJson(json, out);
        console2.log("ledger", address(ledger));
        console2.log("written", out);
    }
}
