// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @notice Interface of the official HSK Chain KYC Soul Bound Token, copied from the
/// "Smart Contract Integration" section of docs.hashkeychain.net (Tools / KYC).
interface IKycSBT {
    enum KycLevel {
        NONE,
        BASIC,
        ADVANCED,
        PREMIUM,
        ULTIMATE
    }

    enum KycStatus {
        NONE,
        APPROVED,
        REVOKED
    }

    function isHuman(address account) external view returns (bool, uint8);

    function getKycInfo(address account)
        external
        view
        returns (string memory ensName, KycLevel level, KycStatus status, uint256 createTime);
}
