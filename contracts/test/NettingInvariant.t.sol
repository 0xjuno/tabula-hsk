// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {TabulaLedger} from "../src/TabulaLedger.sol";
import {IKycSBT} from "../src/interfaces/IKycSBT.sol";
import {MockKycSBT} from "../src/mocks/MockKycSBT.sol";
import {MockUSDC} from "../src/mocks/MockUSDC.sol";

/// Random clearing cycles checked against a model written outside the contract.
/// Each fuzz run: 2 to 12 companies with random KYC levels, then two cycles of random
/// purchases (the second cycle carries the first cycle's unpaid legs as outstanding debt).
/// For every purchase, the ledger's accept or reject must match the model exactly
/// (outstanding + net debit of the open cycle <= KYC base limit). For every close:
/// each company's legs add up to its net position to the cent, the legs move exactly the
/// money that is owed, and there are at most participants - 1 legs.
contract NettingInvariantTest is Test {
    TabulaLedger ledger;
    MockKycSBT kyc;
    MockUSDC usd;

    uint64 constant CYCLE = 1 hours;
    uint64 constant WINDOW = 30 minutes;
    uint256 constant U = 1e6;
    uint256 constant MAX_N = 12;
    uint256[4] BASE = [uint256(100 * U), 250 * U, 500 * U, 1000 * U];

    address[MAX_N] owner;
    address[MAX_N] agent;
    uint256[MAX_N] key;
    uint256[MAX_N] limitOf;
    int256[MAX_N] outstanding; // model: unpaid legs owed by each company
    uint256 nonceSeq = 1;

    function setUp() public {
        vm.warp(1_800_000_000);
        kyc = new MockKycSBT();
        usd = new MockUSDC();
        ledger = new TabulaLedger(IERC20(address(usd)), IKycSBT(address(kyc)), CYCLE, WINDOW, BASE);
    }

    function _join(uint256 n, uint256 seed) internal {
        for (uint256 i; i < n; ++i) {
            owner[i] = address(uint160(0x20000 + i));
            key[i] = 0x1000 + i;
            agent[i] = vm.addr(key[i]);
            uint8 level = uint8(1 + uint256(keccak256(abi.encode(seed, "kyc", i))) % 4); // BASIC..ULTIMATE
            limitOf[i] = BASE[level - 1];
            kyc.setKyc(owner[i], "", IKycSBT.KycLevel(level), IKycSBT.KycStatus.APPROVED);
            vm.startPrank(owner[i]);
            ledger.join();
            (uint8 v, bytes32 r, bytes32 s) =
                vm.sign(key[i], ledger.hashBinding(owner[i], agent[i], ledger.bindingNonce(agent[i])));
            ledger.authorizeAgent(agent[i], type(uint128).max, abi.encodePacked(r, s, v));
            vm.stopPrank();
        }
    }

    // the open cycle in the model: what each company bought and sold
    int256[MAX_N] pay;
    int256[MAX_N] rec;

    /// one random purchase; returns whether the ledger booked it
    uint256 seenOk;
    uint256 seenRefused;

    function _trade(uint256 n, uint256 h) internal returns (bool) {
        uint256 b = h % n;
        uint256 s = (b + 1 + (h >> 8) % (n - 1)) % n;
        uint256 amount = (1 + (h >> 16) % 30000) * U / 100; // $0.01 .. $300.00
        // model: outstanding + net debit of the open cycle must stay within the KYC base limit
        int256 netDebit = pay[b] + int256(amount) - rec[b];
        if (netDebit < 0) netDebit = 0;
        bool expectOk = uint256(outstanding[b] + netDebit) <= limitOf[b];
        TabulaLedger.Tab memory t = TabulaLedger.Tab({
            buyerAgent: agent[b],
            sellerAgent: agent[s],
            amount: amount,
            serviceRef: bytes32(h),
            nonce: nonceSeq++,
            deadline: block.timestamp + 10 minutes
        });
        bytes memory sig = _sign(key[b], t);
        try ledger.recordCharge(t, sig) {
            assertTrue(expectOk, "ledger accepted a purchase over the limit");
            pay[b] += int256(amount);
            rec[s] += int256(amount);
            seenOk++;
            return true;
        } catch (bytes memory err) {
            assertFalse(expectOk, "ledger refused a purchase inside the limit");
            assertEq(bytes4(err), TabulaLedger.CreditLimitExceeded.selector, "refused for another reason");
            seenRefused++;
            return false;
        }
    }

    function _sign(uint256 k, TabulaLedger.Tab memory t) internal view returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 sg) = vm.sign(k, ledger.hashTab(t));
        return abi.encodePacked(r, sg, v);
    }

    function _close(uint256 n, uint64 cyc) internal {
        vm.warp(ledger.cycleEnd(cyc));
        ledger.closeCycle();
        TabulaLedger.Cycle memory c = ledger.getCycle(cyc);
        assertLe(c.legCount, ledger.participantsOf(cyc).length - 1, "more legs than participants - 1");
        int256[MAX_N] memory fromLegs;
        uint256 moved;
        for (uint256 i; i < c.legCount; ++i) {
            TabulaLedger.Leg memory l = ledger.getLeg(c.firstLeg + i);
            moved += l.amount;
            for (uint256 k; k < n; ++k) {
                if (l.debtor == owner[k]) fromLegs[k] -= int256(uint256(l.amount));
                if (l.creditor == owner[k]) fromLegs[k] += int256(uint256(l.amount));
            }
        }
        _checkNets(n, fromLegs, moved, c.netMoved);
    }

    function _checkNets(uint256 n, int256[MAX_N] memory fromLegs, uint256 moved, uint256 netMoved) internal {
        int256 sumNet;
        uint256 owed;
        for (uint256 k; k < n; ++k) {
            int256 net = rec[k] - pay[k];
            sumNet += net;
            if (net > 0) owed += uint256(net);
            assertEq(fromLegs[k], net, "legs do not add up to the net position");
            if (net < 0) outstanding[k] += -net; // the legs stay unpaid into the next cycle
            pay[k] = 0;
            rec[k] = 0;
        }
        assertEq(sumNet, 0, "net positions do not sum to zero");
        assertEq(moved, owed, "legs move more or less than is owed");
        assertEq(netMoved, owed, "cycle netMoved differs");
        for (uint256 k; k < n; ++k) {
            assertEq(ledger.exposureOf(owner[k]), uint256(outstanding[k]), "outstanding differs");
        }
    }

    function _cycle(uint256 n, uint256 seed, uint256 round) internal {
        uint256 trades = 8 + uint256(keccak256(abi.encode(seed, "count", round))) % 41; // 8..48
        uint64 cyc = ledger.currentCycle();
        uint256 ok;
        for (uint256 i; i < trades; ++i) {
            if (_trade(n, uint256(keccak256(abi.encode(seed, round, i))))) ok++;
        }
        if (ok > 0) _close(n, cyc);
    }

    /// forge-config: default.fuzz.runs = 10000
    function testFuzz_randomCyclesMatchModel(uint8 nSeed, uint256 seed) public {
        uint256 n = 2 + uint256(nSeed) % (MAX_N - 1); // 2..12 companies
        _join(n, seed);
        _cycle(n, seed, 0);
        _cycle(n, seed, 1);
    }

    /// The model is not vacuous: over fixed seeds both outcomes happen many times.
    function test_modelSeesAcceptsAndRefusals() public {
        uint256 snap = vm.snapshotState(); // clean ledger and model after setUp
        uint256 okTotal;
        uint256 noTotal;
        for (uint256 seed; seed < 40; ++seed) {
            vm.revertToState(snap); // ledger, model and counters back to zero
            uint256 n = 2 + seed % (MAX_N - 1);
            _join(n, seed);
            _cycle(n, seed, 0);
            _cycle(n, seed, 1);
            okTotal += seenOk;
            noTotal += seenRefused;
        }
        emit log_named_uint("purchases booked", okTotal);
        emit log_named_uint("purchases refused over the limit", noTotal);
        assertGt(okTotal, 100);
        assertGt(noTotal, 100);
    }
}
