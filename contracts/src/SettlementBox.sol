// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";

/// @title SettlementBox
/// @notice One box per settlement leg, deployed by the ledger with CREATE2 (salt = leg id).
/// Its address is known before deployment, so the debtor can pay it through any gateway
/// (HSP included) and the ledger can later prove the payment by reading the box balance.
/// Only the ledger that deployed it can move funds out.
contract SettlementBox {
    using SafeERC20 for IERC20;

    address public immutable ledger;

    error OnlyLedger();

    constructor() {
        ledger = msg.sender;
    }

    function sweep(IERC20 token, address to, uint256 amount) external {
        if (msg.sender != ledger) revert OnlyLedger();
        token.safeTransfer(to, amount);
    }
}
