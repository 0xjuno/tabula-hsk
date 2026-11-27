// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IKycSBT} from "../interfaces/IKycSBT.sol";

/// @notice TESTNET STAND-IN for the official HSK Chain KYC SBT. Same read interface
/// (getKycInfo, isHuman). The ledger takes the SBT address in its constructor, so the
/// official contract replaces this one without code changes once its address is confirmed.
contract MockKycSBT is IKycSBT {
    struct Info {
        string ensName;
        KycLevel level;
        KycStatus status;
        uint256 createTime;
    }

    address public immutable issuer;
    mapping(address => Info) internal _info;

    event KycLevelUpdated(address indexed account, KycLevel level);
    event KycStatusUpdated(address indexed account, KycStatus status);

    error OnlyIssuer();

    constructor() {
        issuer = msg.sender;
    }

    function setKyc(address account, string calldata ensName, KycLevel level, KycStatus status) external {
        if (msg.sender != issuer) revert OnlyIssuer();
        Info storage i = _info[account];
        if (i.createTime == 0) i.createTime = block.timestamp;
        i.ensName = ensName;
        i.level = level;
        i.status = status;
        emit KycLevelUpdated(account, level);
        emit KycStatusUpdated(account, status);
    }

    function getKycInfo(address account)
        external
        view
        returns (string memory ensName, KycLevel level, KycStatus status, uint256 createTime)
    {
        Info storage i = _info[account];
        return (i.ensName, i.level, i.status, i.createTime);
    }

    function isHuman(address account) external view returns (bool, uint8) {
        Info storage i = _info[account];
        return (i.status == KycStatus.APPROVED && i.level != KycLevel.NONE, uint8(i.level));
    }
}
