// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {IERC1271} from "@openzeppelin/contracts/interfaces/IERC1271.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {TabulaLedger} from "../src/TabulaLedger.sol";
import {SettlementBox} from "../src/SettlementBox.sol";
import {IKycSBT} from "../src/interfaces/IKycSBT.sol";
import {MockKycSBT} from "../src/mocks/MockKycSBT.sol";
import {MockUSDC} from "../src/mocks/MockUSDC.sol";

/// @dev Minimal ERC-1271 wallet: valid if signed by its owner key.
contract Wallet1271 is IERC1271 {
    address public immutable owner;

    constructor(address o) {
        owner = o;
    }

    function isValidSignature(bytes32 h, bytes memory sig) external view returns (bytes4) {
        return ECDSA.recover(h, sig) == owner ? IERC1271.isValidSignature.selector : bytes4(0xffffffff);
    }
}

contract TabulaLedgerTest is Test {
    TabulaLedger ledger;
    MockKycSBT kyc;
    MockUSDC usd;

    uint64 constant CYCLE = 1 hours;
    uint64 constant WINDOW = 30 minutes;
    uint256 constant U = 1e6; // one dollar
    uint256 constant NO_CAP = type(uint128).max; // agent cap that never binds

    // members (companies)
    address ownerA = makeAddr("ownerA");
    address ownerB = makeAddr("ownerB");
    address ownerC = makeAddr("ownerC");
    // agents (signing keys)
    uint256 kA = 0xA11CE;
    uint256 kB = 0xB0B;
    uint256 kC = 0xCA7;
    address agentA;
    address agentB;
    address agentC;

    uint256 nonceSeq = 1;

    function setUp() public {
        vm.warp(1_800_000_000);
        kyc = new MockKycSBT();
        usd = new MockUSDC();
        ledger = new TabulaLedger(
            IERC20(address(usd)), IKycSBT(address(kyc)), CYCLE, WINDOW, [uint256(100 * U), 250 * U, 500 * U, 1000 * U]
        );
        agentA = vm.addr(kA);
        agentB = vm.addr(kB);
        agentC = vm.addr(kC);

        _kyc(ownerA, IKycSBT.KycLevel.PREMIUM); // 500
        _kyc(ownerB, IKycSBT.KycLevel.ADVANCED); // 250
        _kyc(ownerC, IKycSBT.KycLevel.BASIC); // 100
        _member(ownerA, kA);
        _member(ownerB, kB);
        _member(ownerC, kC);
    }

    // ------------------------------------------------------------ helpers

    function _kyc(address who, IKycSBT.KycLevel lv) internal {
        kyc.setKyc(who, "", lv, IKycSBT.KycStatus.APPROVED);
    }

    function _member(address owner, uint256 agentKey) internal {
        vm.startPrank(owner);
        ledger.join();
        _bind(owner, agentKey);
        vm.stopPrank();
    }

    function _bindingSig(address owner, uint256 agentKey) internal view returns (bytes memory) {
        address agent = vm.addr(agentKey);
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(agentKey, ledger.hashBinding(owner, agent, ledger.bindingNonce(agent)));
        return abi.encodePacked(r, s, v);
    }

    /// caller must already be pranked as `owner`
    function _bind(address owner, uint256 agentKey) internal {
        ledger.authorizeAgent(vm.addr(agentKey), NO_CAP, _bindingSig(owner, agentKey));
    }

    function _tab(address buyerAgent, address sellerAgent, uint256 amount)
        internal
        returns (TabulaLedger.Tab memory t)
    {
        t = TabulaLedger.Tab({
            buyerAgent: buyerAgent,
            sellerAgent: sellerAgent,
            amount: amount,
            serviceRef: keccak256(abi.encode("svc", nonceSeq)),
            nonce: nonceSeq++,
            deadline: block.timestamp + 10 minutes
        });
    }

    function _sign(uint256 key, TabulaLedger.Tab memory t) internal view returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(key, ledger.hashTab(t));
        return abi.encodePacked(r, s, v);
    }

    function _key(address agent) internal view returns (uint256) {
        if (agent == agentA) return kA;
        if (agent == agentB) return kB;
        return kC;
    }

    function _charge(address buyerAgent, address sellerAgent, uint256 amount) internal {
        TabulaLedger.Tab memory t = _tab(buyerAgent, sellerAgent, amount);
        ledger.recordCharge(t, _sign(_key(buyerAgent), t));
    }

    /// The 12 trade demo cycle. Gross 1,000. Nets: A -60, B -40, C +100.
    function _demoTwelve() internal {
        // buyer pays: A 370, B 360, C 270 (what each agent would have to prefund without credit)
        _charge(agentA, agentB, 120 * U);
        _charge(agentB, agentC, 130 * U);
        _charge(agentC, agentA, 80 * U);
        _charge(agentA, agentC, 90 * U);
        _charge(agentB, agentA, 70 * U);
        _charge(agentC, agentB, 60 * U);
        _charge(agentA, agentB, 50 * U);
        _charge(agentB, agentC, 40 * U);
        _charge(agentC, agentA, 40 * U);
        _charge(agentA, agentC, 110 * U);
        _charge(agentB, agentA, 120 * U);
        _charge(agentC, agentB, 90 * U);
    }

    function _endCycle() internal {
        vm.warp(ledger.cycleEnd(ledger.currentCycle()));
    }

    function _pay(uint256 legId, uint256 amount) internal {
        address box = ledger.settlementAddress(legId);
        usd.mint(box, amount);
    }

    // ------------------------------------------------------------ membership

    function test_join_requiresApprovedKyc() public {
        address x = makeAddr("x");
        vm.prank(x);
        vm.expectRevert(abi.encodeWithSelector(TabulaLedger.KycNotApproved.selector, x));
        ledger.join();

        kyc.setKyc(x, "", IKycSBT.KycLevel.NONE, IKycSBT.KycStatus.APPROVED);
        vm.prank(x);
        vm.expectRevert(abi.encodeWithSelector(TabulaLedger.KycNotApproved.selector, x));
        ledger.join();

        kyc.setKyc(x, "", IKycSBT.KycLevel.ULTIMATE, IKycSBT.KycStatus.REVOKED);
        vm.prank(x);
        vm.expectRevert(abi.encodeWithSelector(TabulaLedger.KycNotApproved.selector, x));
        ledger.join();

        kyc.setKyc(x, "", IKycSBT.KycLevel.ULTIMATE, IKycSBT.KycStatus.APPROVED);
        vm.prank(x);
        ledger.join();
        assertEq(ledger.creditLimit(x), 1000 * U);

        vm.prank(x);
        vm.expectRevert(TabulaLedger.AlreadyMember.selector);
        ledger.join();
    }

    function test_agents_ownership() public {
        address stranger = makeAddr("stranger");
        vm.prank(stranger);
        vm.expectRevert(abi.encodeWithSelector(TabulaLedger.NotMember.selector, stranger));
        ledger.authorizeAgent(address(0x1234), NO_CAP, "");

        bytes memory sigA = _bindingSig(ownerB, kA);
        vm.prank(ownerB);
        vm.expectRevert(abi.encodeWithSelector(TabulaLedger.AgentTaken.selector, agentA));
        ledger.authorizeAgent(agentA, NO_CAP, sigA);

        vm.prank(ownerB);
        vm.expectRevert(abi.encodeWithSelector(TabulaLedger.NotYourAgent.selector, agentA));
        ledger.revokeAgent(agentA);

        vm.prank(ownerA);
        ledger.revokeAgent(agentA);
        assertEq(ledger.agentOf(agentA), address(0));

        TabulaLedger.Tab memory t = _tab(agentA, agentB, 1 * U);
        bytes memory sig = _sign(kA, t);
        vm.expectRevert(abi.encodeWithSelector(TabulaLedger.UnknownAgent.selector, agentA));
        ledger.recordCharge(t, sig);
    }

    function test_agentBinding_needsAgentConsent() public {
        uint256 kNew = 0xBEEF;
        address agentNew = vm.addr(kNew);
        // a member cannot bind an agent without the agent's signature (front-running a
        // competitor's registration to collect its sales is impossible)
        bytes memory forged = _bindingSig(ownerB, kB); // wrong signer
        vm.prank(ownerB);
        vm.expectRevert(TabulaLedger.BadSignature.selector);
        ledger.authorizeAgent(agentNew, NO_CAP, forged);

        // a signature for member A cannot be used by member B
        bytes memory forA = _bindingSig(ownerA, kNew);
        vm.prank(ownerB);
        vm.expectRevert(TabulaLedger.BadSignature.selector);
        ledger.authorizeAgent(agentNew, NO_CAP, forA);

        vm.prank(ownerA);
        ledger.authorizeAgent(agentNew, NO_CAP, forA);
        assertEq(ledger.agentOf(agentNew), ownerA);

        // after a revoke the old binding cannot be replayed (nonce moved on)
        vm.prank(ownerA);
        ledger.revokeAgent(agentNew);
        vm.prank(ownerA);
        vm.expectRevert(TabulaLedger.BadSignature.selector);
        ledger.authorizeAgent(agentNew, NO_CAP, forA);
    }

    function test_limitsByKycLevel() public {
        assertEq(ledger.creditLimit(ownerA), 500 * U);
        assertEq(ledger.creditLimit(ownerB), 250 * U);
        assertEq(ledger.creditLimit(ownerC), 100 * U);
        assertEq(ledger.creditLimit(makeAddr("nobody")), 0);
    }

    // --------------------------------------------------------------- trading

    function test_recordCharge_recordsDebtNoMoneyMoves() public {
        uint256 balBefore = usd.totalSupply();
        TabulaLedger.Tab memory t = _tab(agentA, agentB, 25 * U);
        uint64 cyc = ledger.recordCharge(t, _sign(kA, t));

        TabulaLedger.Position memory pa = ledger.positionOf(cyc, ownerA);
        TabulaLedger.Position memory pb = ledger.positionOf(cyc, ownerB);
        assertEq(pa.payables, 25 * U);
        assertEq(pb.receivables, 25 * U);
        assertEq(ledger.exposureOf(ownerA), 25 * U);
        assertEq(ledger.availableCredit(ownerA), 475 * U);
        assertEq(ledger.totalCharges(), 1);
        assertTrue(ledger.nonceUsed(agentA, t.nonce));
        assertEq(usd.totalSupply(), balBefore);
    }

    function test_recordCharge_rejectsBadSignature() public {
        TabulaLedger.Tab memory t = _tab(agentA, agentB, 5 * U);
        bytes memory sellerSig = _sign(kB, t); // seller cannot invent buyer debt
        vm.expectRevert(TabulaLedger.BadSignature.selector);
        ledger.recordCharge(t, sellerSig);

        bytes memory good = _sign(kA, t);
        t.amount = 50 * U; // tampered amount
        vm.expectRevert(TabulaLedger.BadSignature.selector);
        ledger.recordCharge(t, good);
    }

    function test_recordCharge_rejectsReplayExpiryAndSelfDealing() public {
        TabulaLedger.Tab memory t = _tab(agentA, agentB, 5 * U);
        bytes memory sig = _sign(kA, t);
        ledger.recordCharge(t, sig);
        vm.expectRevert(abi.encodeWithSelector(TabulaLedger.NonceUsed.selector, agentA, t.nonce));
        ledger.recordCharge(t, sig);

        TabulaLedger.Tab memory e = _tab(agentA, agentB, 5 * U);
        bytes memory esig = _sign(kA, e);
        vm.warp(e.deadline + 1);
        vm.expectRevert(abi.encodeWithSelector(TabulaLedger.TabExpired.selector, e.deadline));
        ledger.recordCharge(e, esig);

        address agentA2 = vm.addr(0xA2);
        bytes memory b2 = _bindingSig(ownerA, 0xA2);
        vm.prank(ownerA);
        ledger.authorizeAgent(agentA2, NO_CAP, b2);
        TabulaLedger.Tab memory s = _tab(agentA, agentA2, 5 * U);
        bytes memory ssig = _sign(kA, s);
        vm.expectRevert(abi.encodeWithSelector(TabulaLedger.SelfDealing.selector, ownerA));
        ledger.recordCharge(s, ssig);

        TabulaLedger.Tab memory z = _tab(agentA, agentB, 0);
        bytes memory zsig = _sign(kA, z);
        vm.expectRevert(TabulaLedger.BadAmount.selector);
        ledger.recordCharge(z, zsig);
    }

    function test_recordCharge_rejectsOverLimit() public {
        _charge(agentC, agentA, 90 * U);
        TabulaLedger.Tab memory t = _tab(agentC, agentB, 15 * U);
        bytes memory sig = _sign(kC, t);
        vm.expectRevert(
            abi.encodeWithSelector(TabulaLedger.CreditLimitExceeded.selector, ownerC, 105 * U, 100 * U)
        );
        ledger.recordCharge(t, sig);
        // exactly up to the limit is fine
        _charge(agentC, agentB, 10 * U);
        assertEq(ledger.availableCredit(ownerC), 0);
    }

    function test_receivablesRaiseBuyingPowerInSameCycle() public {
        // C (limit 100) sells 80 to A, then can buy 180 because its net debit is 100
        _charge(agentA, agentC, 80 * U);
        _charge(agentC, agentB, 180 * U);
        assertEq(ledger.exposureOf(ownerC), 100 * U);
        TabulaLedger.Tab memory t = _tab(agentC, agentB, 1 * U);
        bytes memory sig = _sign(kC, t);
        vm.expectRevert(
            abi.encodeWithSelector(TabulaLedger.CreditLimitExceeded.selector, ownerC, 101 * U, 100 * U)
        );
        ledger.recordCharge(t, sig);
    }

    function test_kycRevocationStopsCreditImmediately() public {
        _charge(agentA, agentB, 10 * U);
        kyc.setKyc(ownerA, "", IKycSBT.KycLevel.PREMIUM, IKycSBT.KycStatus.REVOKED);
        TabulaLedger.Tab memory t = _tab(agentA, agentB, 1 * U);
        bytes memory sig = _sign(kA, t);
        vm.expectRevert(abi.encodeWithSelector(TabulaLedger.KycNotApproved.selector, ownerA));
        ledger.recordCharge(t, sig);

        // a revoked seller cannot take new credit sales either
        kyc.setKyc(ownerA, "", IKycSBT.KycLevel.PREMIUM, IKycSBT.KycStatus.APPROVED);
        kyc.setKyc(ownerB, "", IKycSBT.KycLevel.ADVANCED, IKycSBT.KycStatus.REVOKED);
        TabulaLedger.Tab memory t2 = _tab(agentA, agentB, 1 * U);
        bytes memory sig2 = _sign(kA, t2);
        vm.expectRevert(abi.encodeWithSelector(TabulaLedger.KycNotApproved.selector, ownerB));
        ledger.recordCharge(t2, sig2);
    }

    function test_erc1271AgentWallet() public {
        uint256 k = 0x5AFE;
        Wallet1271 w = new Wallet1271(vm.addr(k));
        (uint8 bv, bytes32 br, bytes32 bs) = vm.sign(k, ledger.hashBinding(ownerA, address(w), 0));
        vm.prank(ownerA);
        ledger.authorizeAgent(address(w), NO_CAP, abi.encodePacked(br, bs, bv));
        TabulaLedger.Tab memory t = _tab(address(w), agentB, 3 * U);
        bytes memory sig = _sign(k, t);
        ledger.recordCharge(t, sig);
        assertEq(ledger.exposureOf(ownerA), 3 * U);
    }

    // --------------------------------------------------------------- netting

    function test_closeCycle_onlyAfterEnd() public {
        vm.expectRevert(TabulaLedger.NoOpenCycle.selector);
        ledger.closeCycle();
        _charge(agentA, agentB, 10 * U);
        uint64 cyc = ledger.currentCycle();
        vm.expectRevert(abi.encodeWithSelector(TabulaLedger.CycleNotEnded.selector, cyc, ledger.cycleEnd(cyc)));
        ledger.closeCycle();
    }

    function test_twelveTradesNetToTwoPayments() public {
        _demoTwelve();
        uint64 cyc = ledger.currentCycle();
        _endCycle();
        ledger.closeCycle();

        TabulaLedger.Cycle memory c = ledger.getCycle(cyc);
        assertTrue(c.closed);
        assertEq(c.charges, 12);
        assertEq(c.gross, 1000 * U);
        assertEq(c.legCount, 2);
        assertEq(c.netMoved, 100 * U);

        TabulaLedger.Leg memory l0 = ledger.getLeg(0);
        TabulaLedger.Leg memory l1 = ledger.getLeg(1);
        assertEq(l0.debtor, ownerA);
        assertEq(l0.creditor, ownerC);
        assertEq(l0.amount, 60 * U);
        assertEq(l1.debtor, ownerB);
        assertEq(l1.creditor, ownerC);
        assertEq(l1.amount, 40 * U);
        assertEq(ledger.exposureOf(ownerA), 60 * U);
        assertEq(ledger.exposureOf(ownerB), 40 * U);
        assertEq(ledger.exposureOf(ownerC), 0);
    }

    function test_nextTradeRollsTheCycle() public {
        _charge(agentA, agentB, 10 * U);
        uint64 first = ledger.currentCycle();
        _endCycle();
        _charge(agentB, agentC, 5 * U); // closes the first cycle on the way
        assertTrue(ledger.getCycle(first).closed);
        assertEq(ledger.legCount(), 1);
        assertEq(ledger.openCyclePlusOne(), first + 2);
        // outstanding leg still counts toward A's exposure in the new cycle
        assertEq(ledger.exposureOf(ownerA), 10 * U);
    }

    function test_balancedCycleNeedsNoPayment() public {
        _charge(agentA, agentB, 10 * U);
        _charge(agentB, agentA, 10 * U);
        _endCycle();
        ledger.closeCycle();
        assertEq(ledger.legCount(), 0);
    }

    function test_cycleFull() public {
        for (uint256 i; i < 31; ++i) {
            address o = address(uint160(0x10000 + i));
            uint256 k = 0x9000 + i;
            _kyc(o, IKycSBT.KycLevel.BASIC);
            _member(o, k);
            TabulaLedger.Tab memory t = _tab(vm.addr(k), agentA, 1 * U);
            ledger.recordCharge(t, _sign(k, t));
        }
        // 32 participants now (31 + A). B would be the 33rd.
        TabulaLedger.Tab memory t2 = _tab(agentB, agentA, 1 * U);
        bytes memory sig = _sign(kB, t2);
        vm.expectRevert(abi.encodeWithSelector(TabulaLedger.CycleFull.selector, ledger.currentCycle()));
        ledger.recordCharge(t2, sig);
        // closing 32 participants stays well inside a block
        _endCycle();
        uint256 g = gasleft();
        ledger.closeCycle();
        assertLt(g - gasleft(), 5_000_000);
        assertEq(ledger.legCount(), 31);
    }

    // ------------------------------------------------------------ settlement

    function test_settle_onTimeThroughSettlementAddress() public {
        _demoTwelve();
        _endCycle();
        ledger.closeCycle();
        address box0 = ledger.settlementAddress(0);
        assertEq(box0.code.length, 0);

        _pay(0, 60 * U);
        ledger.collect(0);
        assertGt(box0.code.length, 0);
        assertEq(SettlementBox(box0).ledger(), address(ledger));
        assertEq(usd.balanceOf(ownerC), 60 * U);
        assertEq(usd.balanceOf(box0), 0);
        assertEq(uint8(ledger.getLeg(0).status), uint8(TabulaLedger.LegStatus.Paid));
        assertEq(ledger.exposureOf(ownerA), 0);
        (,,, uint32 onTime,,,,) = ledger.members(ownerA);
        assertEq(onTime, 1);
        // history bonus: +10%
        assertEq(ledger.creditLimit(ownerA), 550 * U);
    }

    function test_settle_withEip3009Authorization() public {
        // the payer signs TransferWithAuthorization to the settlement address, a gateway submits
        _demoTwelve();
        _endCycle();
        ledger.closeCycle();
        usd.mint(agentB, 40 * U);
        address box1 = ledger.settlementAddress(1);
        bytes32 n = keccak256("hsp-1");
        uint256 va = block.timestamp - 1;
        uint256 vb = block.timestamp + 300;
        bytes32 digest = keccak256(
            abi.encodePacked(
                "\x19\x01",
                usd.DOMAIN_SEPARATOR(),
                keccak256(abi.encode(usd.TRANSFER_WITH_AUTHORIZATION_TYPEHASH(), agentB, box1, 40 * U, va, vb, n))
            )
        );
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(kB, digest);
        vm.prank(makeAddr("gateway"));
        usd.transferWithAuthorization(agentB, box1, 40 * U, va, vb, n, abi.encodePacked(r, s, v));
        uint256[] memory ids = new uint256[](2);
        ids[0] = 0;
        ids[1] = 1;
        uint256 got = ledger.collectMany(ids); // leg 0 is unpaid, skipped
        assertEq(got, 40 * U);
        assertEq(usd.balanceOf(ownerC), 40 * U);
        assertEq(uint8(ledger.getLeg(1).status), uint8(TabulaLedger.LegStatus.Paid));
        assertEq(uint8(ledger.getLeg(0).status), uint8(TabulaLedger.LegStatus.Open));
    }

    function test_settle_partialThenRestAndExcessRefund() public {
        _charge(agentA, agentB, 30 * U);
        _endCycle();
        ledger.closeCycle();
        _pay(0, 10 * U);
        ledger.collect(0);
        assertEq(ledger.exposureOf(ownerA), 20 * U);
        assertEq(uint8(ledger.getLeg(0).status), uint8(TabulaLedger.LegStatus.Open));
        _pay(0, 25 * U); // 5 too much
        ledger.collect(0);
        assertEq(usd.balanceOf(ownerB), 30 * U);
        assertEq(usd.balanceOf(ownerA), 5 * U);
        assertEq(uint8(ledger.getLeg(0).status), uint8(TabulaLedger.LegStatus.Paid));
        // money sent after the leg is settled goes back to the debtor
        _pay(0, 2 * U);
        ledger.collect(0);
        assertEq(usd.balanceOf(ownerA), 7 * U);
    }

    function test_collect_nothingAndUnknown() public {
        _charge(agentA, agentB, 30 * U);
        _endCycle();
        ledger.closeCycle();
        vm.expectRevert(abi.encodeWithSelector(TabulaLedger.NothingToCollect.selector, 0));
        ledger.collect(0);
        vm.expectRevert(abi.encodeWithSelector(TabulaLedger.UnknownLeg.selector, 7));
        ledger.collect(7);
    }

    function test_payoutAddressReceivesSettlement() public {
        address treasury = makeAddr("treasuryB");
        vm.prank(ownerB);
        ledger.setPayout(treasury);
        _charge(agentA, agentB, 30 * U);
        _endCycle();
        ledger.closeCycle();
        _pay(0, 30 * U);
        ledger.collect(0);
        assertEq(usd.balanceOf(treasury), 30 * U);
    }

    function test_box_onlyLedgerCanSweep() public {
        _charge(agentA, agentB, 30 * U);
        _endCycle();
        ledger.closeCycle();
        _pay(0, 10 * U);
        ledger.collect(0); // deploys the box
        SettlementBox box = SettlementBox(ledger.settlementAddress(0));
        _pay(0, 5 * U);
        vm.expectRevert(SettlementBox.OnlyLedger.selector);
        box.sweep(IERC20(address(usd)), address(this), 5 * U);
    }

    // --------------------------------------------------------------- overdue

    function test_overdue_freezesBuyerUntilPaid() public {
        _demoTwelve();
        _endCycle();
        ledger.closeCycle();
        uint64 due = ledger.getLeg(1).due;

        vm.expectRevert(abi.encodeWithSelector(TabulaLedger.NotOverdue.selector, 1, due));
        ledger.flagOverdue(1);

        vm.warp(due + 1);
        ledger.flagOverdue(1);
        assertEq(uint8(ledger.getLeg(1).status), uint8(TabulaLedger.LegStatus.Overdue));
        assertEq(ledger.creditLimit(ownerB), 0);

        // B's next purchase is rejected on chain
        TabulaLedger.Tab memory t = _tab(agentB, agentA, 1 * U);
        bytes memory sig = _sign(kB, t);
        vm.expectRevert(abi.encodeWithSelector(TabulaLedger.MemberIsFrozen.selector, ownerB));
        ledger.recordCharge(t, sig);

        // B can still sell (that only creates receivables)
        _charge(agentA, agentB, 5 * U);

        vm.expectRevert(abi.encodeWithSelector(TabulaLedger.LegNotOpen.selector, 1));
        ledger.flagOverdue(1);

        // B pays late: unfrozen, but limit = 250 x 0.75 (late) / 2 (one flag)
        _pay(1, 40 * U);
        ledger.collect(1);
        (, bool frozen,,, uint32 late, uint32 flags, uint32 open,) = ledger.members(ownerB);
        assertFalse(frozen);
        assertEq(late, 1);
        assertEq(flags, 1);
        assertEq(open, 0);
        assertEq(ledger.creditLimit(ownerB), 93_750_000);
    }

    function test_overdue_flagCollectsWhatIsAlreadyPaid() public {
        _charge(agentA, agentB, 30 * U);
        _endCycle();
        ledger.closeCycle();
        _pay(0, 30 * U); // paid in time, nobody collected
        vm.warp(ledger.getLeg(0).due + 1);
        ledger.flagOverdue(0);
        assertEq(uint8(ledger.getLeg(0).status), uint8(TabulaLedger.LegStatus.Paid));
        (, bool frozen,,, uint32 late,,,) = ledger.members(ownerA);
        assertFalse(frozen);
        assertEq(late, 1); // collected after due counts as late: debtors should collect right after paying
    }

    function test_history_bonusCapsAndLatePenaltyClosesLine() public {
        // eleven on-time cycles: bonus caps at +100%
        for (uint256 i; i < 11; ++i) {
            _charge(agentC, agentA, 1 * U);
            _endCycle();
            ledger.closeCycle();
            uint256 id = ledger.legCount() - 1;
            _pay(id, 1 * U);
            ledger.collect(id);
        }
        assertEq(ledger.creditLimit(ownerC), 200 * U);
        // four late settlements close the line
        for (uint256 i; i < 4; ++i) {
            _charge(agentC, agentA, 1 * U);
            _endCycle();
            ledger.closeCycle();
            uint256 id = ledger.legCount() - 1;
            vm.warp(ledger.getLeg(id).due + 1);
            _pay(id, 1 * U);
            ledger.collect(id);
        }
        assertEq(ledger.creditLimit(ownerC), 0);
    }

    // ------------------------------------------------------------------- fuzz

    /// Netting invariants for random trades among three members:
    /// legs <= participants - 1, legs only run from net debtors to net creditors,
    /// and every member's legs add up to its net position.
    // ------------------------------------------------------------ agent caps

    function test_agentCap_limitsAStolenKeyBelowTheCompanyLine() public {
        // A's line is 500. A binds a second agent with a 40 per cycle cap; whoever holds that
        // key can buy 40 this cycle and nothing more, while A's other agent keeps buying.
        uint256 kA2 = 0xA2;
        address agentA2 = vm.addr(kA2);
        bytes memory consent = _bindingSig(ownerA, kA2);
        vm.prank(ownerA);
        ledger.authorizeAgent(agentA2, 40 * U, consent);
        assertEq(ledger.agentCap(agentA2), 40 * U);

        TabulaLedger.Tab memory t1 = _tab(agentA2, agentB, 30 * U);
        ledger.recordCharge(t1, _sign(kA2, t1));
        TabulaLedger.Tab memory t2 = _tab(agentA2, agentC, 15 * U);
        bytes memory s2 = _sign(kA2, t2);
        vm.expectRevert(abi.encodeWithSelector(TabulaLedger.AgentCapExceeded.selector, agentA2, 45 * U, 40 * U));
        ledger.recordCharge(t2, s2);
        assertEq(ledger.agentSpent(ledger.currentCycle(), agentA2), 30 * U);

        // the company line is untouched by the cap: agent A still buys 200
        _charge(agentA, agentB, 200 * U);

        // next cycle the cap resets
        _endCycle();
        TabulaLedger.Tab memory t3 = _tab(agentA2, agentC, 40 * U);
        ledger.recordCharge(t3, _sign(kA2, t3));
    }

    function test_agentCap_onlyItsMemberSetsItAndRevokeClearsIt() public {
        vm.expectRevert(abi.encodeWithSelector(TabulaLedger.NotYourAgent.selector, agentA));
        vm.prank(ownerB);
        ledger.setAgentCap(agentA, 1);

        vm.prank(ownerA);
        vm.expectRevert(TabulaLedger.BadAmount.selector);
        ledger.setAgentCap(agentA, 0);

        vm.prank(ownerA);
        ledger.setAgentCap(agentA, 5 * U);
        TabulaLedger.Tab memory t = _tab(agentA, agentB, 6 * U);
        bytes memory sig = _sign(kA, t);
        vm.expectRevert(abi.encodeWithSelector(TabulaLedger.AgentCapExceeded.selector, agentA, 6 * U, 5 * U));
        ledger.recordCharge(t, sig);

        vm.prank(ownerA);
        ledger.revokeAgent(agentA);
        assertEq(ledger.agentCap(agentA), 0);

        // binding with a zero cap is refused
        bytes memory consent = _bindingSig(ownerA, kA);
        vm.prank(ownerA);
        vm.expectRevert(TabulaLedger.BadAmount.selector);
        ledger.authorizeAgent(agentA, 0, consent);
    }

    // ------------------------------------------------- creditor confirmations

    function test_confirmPaid_creditorBooksAnExternalPayment() public {
        _demoTwelve();
        _endCycle();
        ledger.closeCycle();
        // leg 0: A owes C 60. HSP settled it on another chain straight to C.
        bytes32 tx0 = keccak256("sepolia tx");
        bytes32 ref = keccak256("hsp payment request");

        vm.expectRevert(abi.encodeWithSelector(TabulaLedger.NotCreditor.selector, 0, ownerA));
        vm.prank(ownerA);
        ledger.confirmPaid(0, 60 * U, 11155111, tx0, ref);

        vm.prank(ownerC);
        ledger.confirmPaid(0, 25 * U, 11155111, tx0, ref);
        assertEq(ledger.getLeg(0).paid, 25 * U);
        assertEq(ledger.exposureOf(ownerA), 35 * U);

        // the same payment cannot be booked twice, not even by naming another chain
        vm.prank(ownerC);
        vm.expectRevert(abi.encodeWithSelector(TabulaLedger.PaymentAlreadyConfirmed.selector, ownerC, tx0));
        ledger.confirmPaid(0, 25 * U, 11155111, tx0, ref);
        vm.prank(ownerC);
        vm.expectRevert(abi.encodeWithSelector(TabulaLedger.PaymentAlreadyConfirmed.selector, ownerC, tx0));
        ledger.confirmPaid(0, 25 * U, 133, tx0, ref);

        // a second payment finishes the leg; anything above the open amount is ignored
        vm.prank(ownerC);
        ledger.confirmPaid(0, 50 * U, 11155111, keccak256("second tx"), ref);
        assertEq(ledger.getLeg(0).paid, 60 * U);
        assertEq(uint8(ledger.getLeg(0).status), uint8(TabulaLedger.LegStatus.Paid));
        assertEq(ledger.exposureOf(ownerA), 0);
        (,,, uint32 onTime,,,,) = ledger.members(ownerA);
        assertEq(onTime, 1);
        // no token moved through the ledger
        assertEq(usd.balanceOf(ledger.settlementAddress(0)), 0);

        vm.prank(ownerC);
        vm.expectRevert(abi.encodeWithSelector(TabulaLedger.LegNotOpen.selector, 0));
        ledger.confirmPaid(0, 1, 11155111, keccak256("third tx"), ref);
    }

    function test_confirmPaid_unfreezesAnOverdueDebtor() public {
        _demoTwelve();
        _endCycle();
        ledger.closeCycle();
        vm.warp(ledger.getLeg(1).due + 1);
        ledger.flagOverdue(1);
        assertEq(ledger.creditLimit(ownerB), 0);

        vm.prank(ownerC);
        ledger.confirmPaid(1, 40 * U, 133, keccak256("late hsp tx"), bytes32(0));
        (, bool frozen,,, uint32 late,, uint32 open,) = ledger.members(ownerB);
        assertFalse(frozen);
        assertEq(late, 1);
        assertEq(open, 0);
    }

    function test_confirmPaid_anotherCreditorCannotBlockAPayment() public {
        // A buys from B and from C: two legs, owed to two different creditors
        _charge(agentA, agentB, 30 * U);
        _charge(agentA, agentC, 20 * U);
        _endCycle();
        ledger.closeCycle();
        uint256 legToB = ledger.getLeg(0).creditor == ownerB ? 0 : 1;
        uint256 legToC = 1 - legToB;
        assertEq(ledger.getLeg(legToC).creditor, ownerC);
        bytes32 t = keccak256("A's HSP payment to B");
        // C, creditor of the other leg, books the hash of A's payment to B for its own leg first
        vm.prank(ownerC);
        ledger.confirmPaid(legToC, 1, 11155111, t, bytes32(0));
        // B can still book it for its own leg
        vm.prank(ownerB);
        ledger.confirmPaid(legToB, 30 * U, 11155111, t, bytes32(0));
        assertEq(uint8(ledger.getLeg(legToB).status), uint8(TabulaLedger.LegStatus.Paid));
    }

    // ------------------------------------------------------------ nonce burn

    function test_burnNonce_aRefusedTabCannotBeReplayed() public {
        // C (limit 100) signs a Tab for 150: refused on chain, but the signed call is public
        TabulaLedger.Tab memory t = _tab(agentC, agentB, 150 * U);
        bytes memory sig = _sign(kC, t);
        vm.expectRevert(abi.encodeWithSelector(TabulaLedger.CreditLimitExceeded.selector, ownerC, 150 * U, 100 * U));
        ledger.recordCharge(t, sig);
        // C's company pays for it another way and its agent burns the nonce
        vm.prank(agentC);
        ledger.burnNonce(t.nonce);
        // later C has room again (it sold 200), and someone replays the old Tab: refused
        _charge(agentA, agentC, 200 * U);
        vm.expectRevert(abi.encodeWithSelector(TabulaLedger.NonceUsed.selector, agentC, t.nonce));
        ledger.recordCharge(t, sig);
        // burning a used nonce, or burning twice, reverts
        vm.prank(agentC);
        vm.expectRevert(abi.encodeWithSelector(TabulaLedger.NonceUsed.selector, agentC, t.nonce));
        ledger.burnNonce(t.nonce);
        assertTrue(ledger.nonceUsed(agentC, t.nonce));
    }

    function testFuzz_nettingConservesPositions(uint8[24] calldata pick, uint16[24] calldata amt) public {
        address[3] memory ag = [agentA, agentB, agentC];
        address[3] memory ow = [ownerA, ownerB, ownerC];
        // lift limits so random trades are accepted
        _kyc(ownerA, IKycSBT.KycLevel.ULTIMATE);
        _kyc(ownerB, IKycSBT.KycLevel.ULTIMATE);
        _kyc(ownerC, IKycSBT.KycLevel.ULTIMATE);
        int256[3] memory net;
        uint256 count;
        for (uint256 i; i < 24; ++i) {
            uint256 b = pick[i] % 3;
            uint256 s = (b + 1 + (pick[i] / 3) % 2) % 3;
            uint256 a = (uint256(amt[i]) % 40 + 1) * U;
            TabulaLedger.Tab memory t = _tab(ag[b], ag[s], a);
            try ledger.recordCharge(t, _sign(_key(ag[b]), t)) {
                net[b] -= int256(a);
                net[s] += int256(a);
                count++;
            } catch {}
        }
        vm.assume(count > 0);
        uint64 cyc = ledger.currentCycle();
        _endCycle();
        ledger.closeCycle();
        TabulaLedger.Cycle memory c = ledger.getCycle(cyc);
        assertLe(c.legCount, ledger.participantsOf(cyc).length - 1);

        int256[3] memory fromLegs;
        for (uint256 i; i < c.legCount; ++i) {
            TabulaLedger.Leg memory l = ledger.getLeg(c.firstLeg + i);
            for (uint256 k; k < 3; ++k) {
                if (l.debtor == ow[k]) fromLegs[k] -= int256(uint256(l.amount));
                if (l.creditor == ow[k]) fromLegs[k] += int256(uint256(l.amount));
            }
        }
        for (uint256 k; k < 3; ++k) {
            assertEq(fromLegs[k], net[k]);
        }
    }

    function test_constructorRejectsBadConfig() public {
        vm.expectRevert(TabulaLedger.BadConfig.selector);
        new TabulaLedger(IERC20(address(usd)), IKycSBT(address(kyc)), 0, WINDOW, [uint256(1), 2, 3, 4]);
        vm.expectRevert(TabulaLedger.BadConfig.selector);
        new TabulaLedger(IERC20(address(usd)), IKycSBT(address(kyc)), CYCLE, WINDOW, [uint256(5), 2, 3, 4]);
        vm.expectRevert(TabulaLedger.ZeroAddress.selector);
        new TabulaLedger(IERC20(address(0)), IKycSBT(address(kyc)), CYCLE, WINDOW, [uint256(1), 2, 3, 4]);
    }
}
