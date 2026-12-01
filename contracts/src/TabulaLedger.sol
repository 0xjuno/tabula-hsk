// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import {SignatureChecker} from "@openzeppelin/contracts/utils/cryptography/SignatureChecker.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {IKycSBT} from "./interfaces/IKycSBT.sol";
import {SettlementBox} from "./SettlementBox.sol";

/// @title TabulaLedger
/// @notice A clearing ledger for agent to agent commerce.
///
/// Members are companies that hold an approved HSK Chain KYC SBT. Each member authorizes
/// the agents (signing keys or ERC-1271 wallets) that buy and sell on its behalf; the agent
/// countersigns the binding, and the member sets how much that agent may buy per cycle, so
/// a stolen agent key costs at most that cap, not the company's whole credit line.
///
/// 1. Trade on credit: a buyer agent signs an EIP-712 Tab for a service; the seller submits
///    it. The ledger records a payable for the buyer's member and a receivable for the
///    seller's member. No money moves.
/// 2. Credit limit: each member may carry a net debit up to a limit derived on chain from its
///    KYC level and its settlement history. A trade that would exceed it reverts.
/// 3. Netting: at the end of every cycle the ledger nets all positions multilaterally and
///    produces at most (participants - 1) settlement legs.
/// 4. Settlement: each leg has its own deposit address (a CREATE2 SettlementBox). The debtor
///    pays that address through HSP; anyone can then call collect() and the ledger verifies
///    the payment from the box balance and forwards it to the creditor.
///    When the payment cannot land in the box (HSP settled it on another chain, or straight
///    to the creditor), the creditor itself confirms it with confirmPaid(). Only the creditor
///    of a leg can do that, so a member can only ever mark its own receivable as received.
/// 5. Overdue: a leg unpaid after its due time can be flagged by anyone. The debtor member is
///    frozen (no new purchases) until every overdue leg is paid, and its limit is halved per
///    flag, permanently.
///
/// There is no admin and no upgrade path. Every rule above is in this file.
contract TabulaLedger is EIP712, ReentrancyGuard {
    // ------------------------------------------------------------------ types

    struct Tab {
        address buyerAgent;
        address sellerAgent;
        uint256 amount;
        bytes32 serviceRef;
        uint256 nonce;
        uint256 deadline;
    }

    enum LegStatus {
        None,
        Open,
        Paid,
        Overdue
    }

    struct Leg {
        uint64 cycle;
        uint64 due;
        address debtor;
        address creditor;
        uint128 amount;
        uint128 paid;
        LegStatus status;
    }

    struct Member {
        bool joined;
        bool frozen;
        address payout;
        uint32 onTimeLegs;
        uint32 lateLegs;
        uint32 overdueFlags;
        uint32 overdueOpen;
        uint128 outstanding;
    }

    struct Position {
        uint128 payables;
        uint128 receivables;
    }

    struct Cycle {
        bool closed;
        uint32 charges;
        uint32 firstLeg;
        uint32 legCount;
        uint64 closedAt;
        uint128 gross;
        uint128 netMoved;
    }

    // ------------------------------------------------------------- constants

    bytes32 public constant TAB_TYPEHASH = keccak256(
        "Tab(address buyerAgent,address sellerAgent,uint256 amount,bytes32 serviceRef,uint256 nonce,uint256 deadline)"
    );

    bytes32 public constant BINDING_TYPEHASH = keccak256("AgentBinding(address member,address agent,uint256 nonce)");

    uint256 public constant MAX_PARTICIPANTS = 32;
    uint256 public constant HISTORY_BONUS_PCT = 10; // per on-time leg
    uint256 public constant HISTORY_BONUS_CAP = 10; // legs counted for the bonus
    uint256 public constant LATE_PENALTY_PCT = 25; // per late leg

    // ------------------------------------------------------------ immutables

    IERC20 public immutable token;
    IKycSBT public immutable kyc;
    uint64 public immutable genesis;
    uint64 public immutable cycleLength;
    uint64 public immutable paymentWindow;
    uint256 public immutable limitBasic;
    uint256 public immutable limitAdvanced;
    uint256 public immutable limitPremium;
    uint256 public immutable limitUltimate;
    bytes32 public immutable boxInitCodeHash;

    // ----------------------------------------------------------------- state

    mapping(address member => Member) public members;
    mapping(address agent => address member) public agentOf;
    mapping(address agent => mapping(uint256 nonce => bool)) public nonceUsed;
    mapping(address agent => uint256) public bindingNonce;
    /// @notice Most an agent may buy in one cycle, set by its member.
    mapping(address agent => uint256) public agentCap;
    mapping(uint64 cycleId => mapping(address agent => uint256)) public agentSpent;
    /// @notice External payments a creditor already confirmed, per chain id and transaction.
    mapping(address creditor => mapping(bytes32 paymentTx => bool)) public paymentConfirmed;

    mapping(uint64 cycleId => Cycle) internal _cycles;
    mapping(uint64 cycleId => address[]) internal _participants;
    mapping(uint64 cycleId => mapping(address member => Position)) internal _positions;
    mapping(uint64 cycleId => mapping(address member => bool)) internal _inCycle;

    Leg[] internal _legs;

    /// @dev cycle id + 1 of the only cycle holding unnetted charges, 0 if none.
    uint64 public openCyclePlusOne;
    uint256 public totalCharges;

    // ---------------------------------------------------------------- events

    event MemberJoined(address indexed member, uint8 kycLevel);
    event AgentAuthorized(address indexed member, address indexed agent);
    event AgentRevoked(address indexed member, address indexed agent);
    event AgentCapSet(address indexed member, address indexed agent, uint256 cap);
    event NonceBurned(address indexed agent, uint256 nonce);
    event PayoutChanged(address indexed member, address payout);
    event ChargeRecorded(
        uint64 indexed cycle,
        address indexed buyer,
        address indexed seller,
        address buyerAgent,
        address sellerAgent,
        uint256 amount,
        bytes32 serviceRef,
        uint256 nonce
    );
    event CycleClosed(
        uint64 indexed cycle, uint256 participants, uint256 charges, uint256 gross, uint256 netMoved, uint256 legs
    );
    event LegCreated(
        uint256 indexed legId,
        uint64 indexed cycle,
        address indexed debtor,
        address creditor,
        uint256 amount,
        uint64 due,
        address settlementAddress
    );
    event LegPayment(uint256 indexed legId, uint256 amount, uint256 paidTotal);
    event LegSettled(uint256 indexed legId, bool onTime);
    event LegOverdue(uint256 indexed legId, address indexed debtor);
    event ExcessRefunded(uint256 indexed legId, address to, uint256 amount);
    event PaymentConfirmed(
        uint256 indexed legId, address indexed creditor, uint256 amount, uint256 chainId, bytes32 paymentTx, bytes32 ref
    );
    event MemberFrozen(address indexed member);
    event MemberUnfrozen(address indexed member);

    // ---------------------------------------------------------------- errors

    error KycNotApproved(address account);
    error AlreadyMember();
    error NotMember(address account);
    error AgentTaken(address agent);
    error NotYourAgent(address agent);
    error UnknownAgent(address agent);
    error SelfDealing(address member);
    error BadAmount();
    error TabExpired(uint256 deadline);
    error NonceUsed(address agent, uint256 nonce);
    error BadSignature();
    error MemberIsFrozen(address member);
    error CreditLimitExceeded(address member, uint256 exposure, uint256 limit);
    error CycleFull(uint64 cycle);
    error NoOpenCycle();
    error CycleNotEnded(uint64 cycle, uint256 endsAt);
    error UnknownLeg(uint256 legId);
    error NothingToCollect(uint256 legId);
    error NotOverdue(uint256 legId, uint64 due);
    error LegNotOpen(uint256 legId);
    error ZeroAddress();
    error BadConfig();
    error AgentCapExceeded(address agent, uint256 spent, uint256 cap);
    error NotCreditor(uint256 legId, address caller);
    error PaymentAlreadyConfirmed(address creditor, bytes32 paymentTx);

    // ----------------------------------------------------------- constructor

    /// @param limits_ base credit limit in token units for KYC levels BASIC, ADVANCED,
    ///        PREMIUM, ULTIMATE (NONE always gets 0).
    constructor(
        IERC20 token_,
        IKycSBT kyc_,
        uint64 cycleLength_,
        uint64 paymentWindow_,
        uint256[4] memory limits_
    ) EIP712("Tabula", "1") {
        if (address(token_) == address(0) || address(kyc_) == address(0)) revert ZeroAddress();
        if (cycleLength_ == 0 || paymentWindow_ == 0) revert BadConfig();
        if (limits_[0] > limits_[1] || limits_[1] > limits_[2] || limits_[2] > limits_[3]) revert BadConfig();
        token = token_;
        kyc = kyc_;
        genesis = uint64(block.timestamp);
        cycleLength = cycleLength_;
        paymentWindow = paymentWindow_;
        limitBasic = limits_[0];
        limitAdvanced = limits_[1];
        limitPremium = limits_[2];
        limitUltimate = limits_[3];
        boxInitCodeHash = keccak256(type(SettlementBox).creationCode);
    }

    // ------------------------------------------------------------ membership

    /// @notice Join as a member. The caller must hold an approved KYC SBT (level BASIC or higher).
    function join() external {
        Member storage m = members[msg.sender];
        if (m.joined) revert AlreadyMember();
        (bool ok, uint8 level) = kycLevel(msg.sender);
        if (!ok) revert KycNotApproved(msg.sender);
        m.joined = true;
        m.payout = msg.sender;
        emit MemberJoined(msg.sender, level);
    }

    /// @notice Bind an agent to the calling member. The agent must consent by signing an
    /// EIP-712 AgentBinding (ECDSA or ERC-1271), so nobody can bind someone else's agent
    /// and collect the receivables of its sales. `cap` is the most this agent may buy in one
    /// cycle; the member's own credit limit still applies on top.
    function authorizeAgent(address agent, uint256 cap, bytes calldata agentSignature) external {
        if (!members[msg.sender].joined) revert NotMember(msg.sender);
        if (agent == address(0)) revert ZeroAddress();
        if (agentOf[agent] != address(0)) revert AgentTaken(agent);
        if (cap == 0) revert BadAmount();
        bytes32 digest = hashBinding(msg.sender, agent, bindingNonce[agent]);
        if (!SignatureChecker.isValidSignatureNow(agent, digest, agentSignature)) revert BadSignature();
        bindingNonce[agent] += 1;
        agentOf[agent] = msg.sender;
        agentCap[agent] = cap;
        emit AgentAuthorized(msg.sender, agent);
        emit AgentCapSet(msg.sender, agent, cap);
    }

    /// @notice Raise or lower an agent's per-cycle cap. Takes effect on the next purchase.
    function setAgentCap(address agent, uint256 cap) external {
        if (agentOf[agent] != msg.sender) revert NotYourAgent(agent);
        if (cap == 0) revert BadAmount();
        agentCap[agent] = cap;
        emit AgentCapSet(msg.sender, agent, cap);
    }

    function revokeAgent(address agent) external {
        if (agentOf[agent] != msg.sender) revert NotYourAgent(agent);
        delete agentOf[agent];
        delete agentCap[agent];
        emit AgentRevoked(msg.sender, agent);
    }

    /// @notice An agent retires one of its own Tab nonces, so a Tab it signed can never be
    /// recorded later. Used when the ledger refused a purchase on credit and the agent's company
    /// paid for it another way: the refused call is public, and without this anyone could
    /// replay it once the buyer has room on its line again.
    function burnNonce(uint256 nonce) external {
        if (nonceUsed[msg.sender][nonce]) revert NonceUsed(msg.sender, nonce);
        nonceUsed[msg.sender][nonce] = true;
        emit NonceBurned(msg.sender, nonce);
    }

    function hashBinding(address member, address agent, uint256 nonce) public view returns (bytes32) {
        return _hashTypedDataV4(keccak256(abi.encode(BINDING_TYPEHASH, member, agent, nonce)));
    }

    function setPayout(address payout) external {
        if (!members[msg.sender].joined) revert NotMember(msg.sender);
        if (payout == address(0)) revert ZeroAddress();
        members[msg.sender].payout = payout;
        emit PayoutChanged(msg.sender, payout);
    }

    // --------------------------------------------------------------- trading

    function hashTab(Tab calldata t) public view returns (bytes32) {
        return _hashTypedDataV4(
            keccak256(
                abi.encode(TAB_TYPEHASH, t.buyerAgent, t.sellerAgent, t.amount, t.serviceRef, t.nonce, t.deadline)
            )
        );
    }

    /// @notice Record a purchase on credit. Usually submitted by the seller agent after the
    /// buyer agent signed the Tab. Reverts (on chain, visible in the explorer) when the buyer
    /// is frozen, not KYC approved, would exceed its credit limit, or the buyer agent would
    /// exceed its per-cycle cap.
    function recordCharge(Tab calldata t, bytes calldata signature) external nonReentrant returns (uint64 cycleId) {
        (address buyer, address seller) = _checkTab(t, signature);
        _rollCycle();
        cycleId = currentCycle();
        _checkCredit(cycleId, buyer, seller, t.amount);
        uint256 spent = agentSpent[cycleId][t.buyerAgent] + t.amount;
        if (spent > agentCap[t.buyerAgent]) revert AgentCapExceeded(t.buyerAgent, spent, agentCap[t.buyerAgent]);
        agentSpent[cycleId][t.buyerAgent] = spent;
        _book(cycleId, buyer, seller, t);
    }

    function _checkTab(Tab calldata t, bytes calldata signature) internal returns (address buyer, address seller) {
        if (block.timestamp > t.deadline) revert TabExpired(t.deadline);
        if (t.amount == 0 || t.amount > type(uint128).max) revert BadAmount();
        buyer = agentOf[t.buyerAgent];
        seller = agentOf[t.sellerAgent];
        if (buyer == address(0)) revert UnknownAgent(t.buyerAgent);
        if (seller == address(0)) revert UnknownAgent(t.sellerAgent);
        if (buyer == seller) revert SelfDealing(buyer);
        if (nonceUsed[t.buyerAgent][t.nonce]) revert NonceUsed(t.buyerAgent, t.nonce);
        nonceUsed[t.buyerAgent][t.nonce] = true;
        if (!SignatureChecker.isValidSignatureNow(t.buyerAgent, hashTab(t), signature)) revert BadSignature();
    }

    function _checkCredit(uint64 cycleId, address buyer, address seller, uint256 amount) internal view {
        Member storage b = members[buyer];
        if (b.frozen) revert MemberIsFrozen(buyer);
        (bool buyerOk,) = kycLevel(buyer);
        if (!buyerOk) revert KycNotApproved(buyer);
        (bool sellerOk,) = kycLevel(seller);
        if (!sellerOk) revert KycNotApproved(seller);
        Position storage bp = _positions[cycleId][buyer];
        uint256 newPayables = uint256(bp.payables) + amount;
        uint256 netDebit = newPayables > bp.receivables ? newPayables - bp.receivables : 0;
        uint256 exposure = uint256(b.outstanding) + netDebit;
        uint256 limit = creditLimit(buyer);
        if (exposure > limit) revert CreditLimitExceeded(buyer, exposure, limit);
    }

    function _book(uint64 cycleId, address buyer, address seller, Tab calldata t) internal {
        _touch(cycleId, buyer);
        _touch(cycleId, seller);
        _positions[cycleId][buyer].payables += uint128(t.amount);
        _positions[cycleId][seller].receivables += uint128(t.amount);
        Cycle storage c = _cycles[cycleId];
        c.charges += 1;
        c.gross += uint128(t.amount);
        openCyclePlusOne = cycleId + 1;
        totalCharges += 1;
        emit ChargeRecorded(cycleId, buyer, seller, t.buyerAgent, t.sellerAgent, t.amount, t.serviceRef, t.nonce);
    }

    // --------------------------------------------------------------- netting

    /// @notice Net the open cycle once its time is over. Anyone can call it (a keeper, or
    /// the next trade does it automatically).
    function closeCycle() external nonReentrant returns (uint64 cycleId) {
        if (openCyclePlusOne == 0) revert NoOpenCycle();
        cycleId = openCyclePlusOne - 1;
        uint256 endsAt = cycleEnd(cycleId);
        if (block.timestamp < endsAt) revert CycleNotEnded(cycleId, endsAt);
        _close(cycleId);
    }

    function _rollCycle() internal {
        uint64 open = openCyclePlusOne;
        if (open != 0 && open - 1 < currentCycle()) _close(open - 1);
    }

    function _touch(uint64 cycleId, address member) internal {
        if (_inCycle[cycleId][member]) return;
        if (_participants[cycleId].length >= MAX_PARTICIPANTS) revert CycleFull(cycleId);
        _inCycle[cycleId][member] = true;
        _participants[cycleId].push(member);
    }

    struct Bal {
        address who;
        uint256 amt;
    }

    struct Flow {
        address from;
        address to;
        uint256 amount;
    }

    function _close(uint64 cycleId) internal {
        Cycle storage c = _cycles[cycleId];
        c.closed = true;
        c.closedAt = uint64(block.timestamp);
        c.firstLeg = uint32(_legs.length);
        openCyclePlusOne = 0;

        (Flow[] memory flows, uint256 k) = netFlows(cycleId);
        uint64 due = uint64(block.timestamp) + paymentWindow;
        uint256 moved;
        for (uint256 i; i < k; ++i) {
            _openLeg(cycleId, due, flows[i]);
            moved += flows[i].amount;
        }
        c.legCount = uint32(k);
        c.netMoved = uint128(moved);
        emit CycleClosed(cycleId, _participants[cycleId].length, c.charges, c.gross, moved, k);
    }

    function _openLeg(uint64 cycleId, uint64 due, Flow memory f) internal {
        uint256 legId = _legs.length;
        _legs.push(
            Leg({
                cycle: cycleId,
                due: due,
                debtor: f.from,
                creditor: f.to,
                amount: uint128(f.amount),
                paid: 0,
                status: LegStatus.Open
            })
        );
        members[f.from].outstanding += uint128(f.amount);
        emit LegCreated(legId, cycleId, f.from, f.to, f.amount, due, settlementAddress(legId));
    }

    /// @notice Multilateral netting of a cycle: net debtors pay net creditors, matched in
    /// join order. Produces at most (participants - 1) flows.
    function netFlows(uint64 cycleId) public view returns (Flow[] memory flows, uint256 k) {
        (Bal[] memory d, uint256 nd, Bal[] memory c, uint256 nc) = _split(cycleId);
        flows = new Flow[](nd + nc);
        uint256 i;
        uint256 j;
        while (i < nd && j < nc) {
            uint256 x = d[i].amt < c[j].amt ? d[i].amt : c[j].amt;
            flows[k++] = Flow({from: d[i].who, to: c[j].who, amount: x});
            d[i].amt -= x;
            c[j].amt -= x;
            if (d[i].amt == 0) ++i;
            if (c[j].amt == 0) ++j;
        }
    }

    function _split(uint64 cycleId)
        internal
        view
        returns (Bal[] memory d, uint256 nd, Bal[] memory c, uint256 nc)
    {
        address[] storage parts = _participants[cycleId];
        uint256 n = parts.length;
        d = new Bal[](n);
        c = new Bal[](n);
        for (uint256 i; i < n; ++i) {
            Position storage p = _positions[cycleId][parts[i]];
            if (p.payables > p.receivables) d[nd++] = Bal(parts[i], p.payables - p.receivables);
            else if (p.receivables > p.payables) c[nc++] = Bal(parts[i], p.receivables - p.payables);
        }
    }

    // ------------------------------------------------------------ settlement

    /// @notice Deposit address for a leg. Pay the leg amount here (through HSP or any transfer).
    function settlementAddress(uint256 legId) public view returns (address) {
        return address(
            uint160(uint256(keccak256(abi.encodePacked(bytes1(0xff), address(this), bytes32(legId), boxInitCodeHash))))
        );
    }

    /// @notice Verify what has been paid into a leg's settlement address and forward it to
    /// the creditor. Anyone can call it.
    function collect(uint256 legId) external nonReentrant returns (uint256 taken) {
        taken = _collect(legId);
        if (taken == 0) revert NothingToCollect(legId);
    }

    /// @notice Batch version for keepers. Skips legs with nothing to collect.
    function collectMany(uint256[] calldata legIds) external nonReentrant returns (uint256 total) {
        for (uint256 k; k < legIds.length; ++k) {
            total += _collect(legIds[k]);
        }
    }

    function _collect(uint256 legId) internal returns (uint256 moved) {
        if (legId >= _legs.length) revert UnknownLeg(legId);
        Leg storage L = _legs[legId];
        address box = settlementAddress(legId);
        uint256 bal = token.balanceOf(box);
        if (bal == 0) return 0;

        uint256 remaining = uint256(L.amount) - L.paid;
        uint256 take = bal < remaining ? bal : remaining;
        uint256 excess = bal - take;
        (bool settledNow, bool onTime) = _applyPayment(L, take);

        if (box.code.length == 0) {
            new SettlementBox{salt: bytes32(legId)}();
        }
        if (take > 0) {
            SettlementBox(box).sweep(token, members[L.creditor].payout, take);
            emit LegPayment(legId, take, L.paid);
            if (settledNow) emit LegSettled(legId, onTime);
        }
        if (excess > 0) {
            address refundTo = members[L.debtor].payout;
            SettlementBox(box).sweep(token, refundTo, excess);
            emit ExcessRefunded(legId, refundTo, excess);
        }
        moved = bal;
    }

    /// @dev Book `take` against a leg: lower the debtor's outstanding, and once the leg is fully
    /// paid count it as on time or late and lift the freeze if it was the last overdue leg.
    function _applyPayment(Leg storage L, uint256 take) internal returns (bool settledNow, bool onTime) {
        if (take == 0) return (false, false);
        Member storage d = members[L.debtor];
        L.paid += uint128(take);
        d.outstanding -= uint128(take);
        if (L.paid == L.amount) {
            settledNow = true;
            onTime = L.status == LegStatus.Open && block.timestamp <= L.due;
            if (onTime) d.onTimeLegs += 1;
            else d.lateLegs += 1;
            if (L.status == LegStatus.Overdue) {
                d.overdueOpen -= 1;
                if (d.overdueOpen == 0) {
                    d.frozen = false;
                    emit MemberUnfrozen(L.debtor);
                }
            }
            L.status = LegStatus.Paid;
        }
    }

    /// @notice The creditor of a leg confirms a payment that did not go through the leg's
    /// settlement address: an HSP payment settled on another chain, or paid straight to the
    /// creditor. `paymentTx` is the payment transaction on `chainId` and `ref` the HSP payment
    /// request id (or any reference). A creditor can use each payment transaction once, across
    /// all its legs and whatever chain id it names; another creditor's use of the same hash does
    /// not block it. Only the creditor may call this, and it can only lower what is owed to
    /// itself, so the ledger trusts nobody new. Anything above the open amount is ignored.
    function confirmPaid(uint256 legId, uint256 amount, uint256 chainId, bytes32 paymentTx, bytes32 ref)
        external
        nonReentrant
    {
        if (legId >= _legs.length) revert UnknownLeg(legId);
        Leg storage L = _legs[legId];
        if (msg.sender != L.creditor) revert NotCreditor(legId, msg.sender);
        if (L.status != LegStatus.Open && L.status != LegStatus.Overdue) revert LegNotOpen(legId);
        if (amount == 0 || paymentTx == bytes32(0)) revert BadAmount();
        if (paymentConfirmed[msg.sender][paymentTx]) revert PaymentAlreadyConfirmed(msg.sender, paymentTx);
        paymentConfirmed[msg.sender][paymentTx] = true;
        uint256 remaining = uint256(L.amount) - L.paid;
        uint256 take = amount < remaining ? amount : remaining;
        (bool settledNow, bool onTime) = _applyPayment(L, take);
        emit PaymentConfirmed(legId, msg.sender, take, chainId, paymentTx, ref);
        emit LegPayment(legId, take, L.paid);
        if (settledNow) emit LegSettled(legId, onTime);
    }

    /// @notice Flag a leg that is still unpaid after its due time. Freezes the debtor.
    /// Anything already sitting in the settlement address is collected first.
    function flagOverdue(uint256 legId) external nonReentrant {
        if (legId >= _legs.length) revert UnknownLeg(legId);
        Leg storage L = _legs[legId];
        if (L.status != LegStatus.Open) revert LegNotOpen(legId);
        if (block.timestamp <= L.due) revert NotOverdue(legId, L.due);
        _collect(legId);
        if (L.status != LegStatus.Open) return; // fully paid by what was in the box (late)
        L.status = LegStatus.Overdue;
        Member storage d = members[L.debtor];
        d.overdueOpen += 1;
        d.overdueFlags += 1;
        emit LegOverdue(legId, L.debtor);
        if (!d.frozen) {
            d.frozen = true;
            emit MemberFrozen(L.debtor);
        }
    }

    // ----------------------------------------------------------------- views

    function currentCycle() public view returns (uint64) {
        return uint64((block.timestamp - genesis) / cycleLength);
    }

    function cycleEnd(uint64 cycleId) public view returns (uint256) {
        return uint256(genesis) + (uint256(cycleId) + 1) * cycleLength;
    }

    function kycLevel(address account) public view returns (bool approved, uint8 level) {
        try kyc.getKycInfo(account) returns (string memory, IKycSBT.KycLevel lv, IKycSBT.KycStatus st, uint256) {
            if (st == IKycSBT.KycStatus.APPROVED && lv != IKycSBT.KycLevel.NONE) return (true, uint8(lv));
        } catch {}
        return (false, 0);
    }

    function baseLimitOf(uint8 level) public view returns (uint256) {
        if (level == 1) return limitBasic;
        if (level == 2) return limitAdvanced;
        if (level == 3) return limitPremium;
        if (level >= 4) return limitUltimate;
        return 0;
    }

    /// @notice Credit limit = KYC base x (1 + 10% per on-time leg, up to +100%)
    ///         x (1 - 25% per late leg), halved per overdue flag. 0 while frozen.
    function creditLimit(address member) public view returns (uint256) {
        Member storage m = members[member];
        if (!m.joined || m.frozen) return 0;
        (bool ok, uint8 level) = kycLevel(member);
        if (!ok) return 0;
        uint256 lim = baseLimitOf(level);
        uint256 bonus = m.onTimeLegs > HISTORY_BONUS_CAP ? HISTORY_BONUS_CAP : m.onTimeLegs;
        lim = lim * (100 + HISTORY_BONUS_PCT * bonus) / 100;
        uint256 cut = uint256(m.lateLegs) * LATE_PENALTY_PCT;
        if (cut >= 100) return 0;
        lim = lim * (100 - cut) / 100;
        if (m.overdueFlags >= 64) return 0;
        return lim >> m.overdueFlags;
    }

    /// @notice Unpaid legs plus the net debit of the cycle that is still open.
    function exposureOf(address member) public view returns (uint256) {
        uint256 e = members[member].outstanding;
        uint64 open = openCyclePlusOne;
        if (open != 0) {
            Position storage p = _positions[open - 1][member];
            if (p.payables > p.receivables) e += p.payables - p.receivables;
        }
        return e;
    }

    function availableCredit(address member) external view returns (uint256) {
        uint256 lim = creditLimit(member);
        uint256 e = exposureOf(member);
        return lim > e ? lim - e : 0;
    }

    function getCycle(uint64 cycleId) external view returns (Cycle memory) {
        return _cycles[cycleId];
    }

    function participantsOf(uint64 cycleId) external view returns (address[] memory) {
        return _participants[cycleId];
    }

    function positionOf(uint64 cycleId, address member) external view returns (Position memory) {
        return _positions[cycleId][member];
    }

    function getLeg(uint256 legId) external view returns (Leg memory) {
        if (legId >= _legs.length) revert UnknownLeg(legId);
        return _legs[legId];
    }

    function legCount() external view returns (uint256) {
        return _legs.length;
    }

    function domainSeparator() external view returns (bytes32) {
        return _domainSeparatorV4();
    }
}
