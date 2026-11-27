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
///   SETTLEMENT_ATTESTOR      key that may book payments settled on another chain (default none)
///   DEPLOY_OUT               output file, default deployments/<chainid>.json
contract Deploy is Script {
    struct Cfg {
        uint256 pk;
        address kyc;
        address token;
        bool mockKyc;
        bool mockToken;
        uint64 cycle;
        uint64 window;
        uint256 unit;
        address attestor;
        string out;
    }

    function run() external {
        Cfg memory c;
        c.pk = vm.envUint("DEPLOYER_KEY");
        c.kyc = vm.envOr("KYC_SBT", address(0));
        c.token = vm.envOr("SETTLEMENT_TOKEN", address(0));
        c.cycle = uint64(vm.envOr("CYCLE_SECONDS", uint256(120)));
        c.window = uint64(vm.envOr("PAYMENT_WINDOW_SECONDS", uint256(90)));
        c.unit = vm.envOr("LIMIT_UNIT", uint256(1e6));
        c.attestor = vm.envOr("SETTLEMENT_ATTESTOR", address(0));
        c.out = vm.envOr("DEPLOY_OUT", string.concat("deployments/", vm.toString(block.chainid), ".json"));
        c.mockKyc = c.kyc == address(0);
        c.mockToken = c.token == address(0);

        vm.startBroadcast(c.pk);
        if (c.mockKyc) c.kyc = address(new MockKycSBT());
        if (c.mockToken) c.token = address(new MockUSDC());
        TabulaLedger ledger = new TabulaLedger(
            IERC20(c.token),
            IKycSBT(c.kyc),
            c.cycle,
            c.window,
            [100 * c.unit, 250 * c.unit, 500 * c.unit, 1000 * c.unit],
            c.attestor
        );
        vm.stopBroadcast();
        _write(c, ledger);
    }

    function _write(Cfg memory c, TabulaLedger ledger) internal {
        vm.createDir("deployments", true);
        string memory j = "deploy";
        vm.serializeUint(j, "chainId", block.chainid);
        vm.serializeUint(j, "deployBlock", block.number);
        vm.serializeAddress(j, "deployer", vm.addr(c.pk));
        vm.serializeAddress(j, "kycSbt", c.kyc);
        vm.serializeBool(j, "kycSbtIsMock", c.mockKyc);
        vm.serializeAddress(j, "token", c.token);
        vm.serializeBool(j, "tokenIsMock", c.mockToken);
        vm.serializeUint(j, "cycleSeconds", c.cycle);
        vm.serializeUint(j, "paymentWindowSeconds", c.window);
        vm.serializeUint(j, "genesis", ledger.genesis());
        vm.serializeAddress(j, "settlementAttestor", c.attestor);
        string memory json = vm.serializeAddress(j, "ledger", address(ledger));
        vm.writeJson(json, c.out);
        console2.log("ledger", address(ledger));
        console2.log("written", c.out);
    }
}