// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {IERC721} from "@openzeppelin/contracts/token/ERC721/IERC721.sol";
import {IERC721Receiver} from "@openzeppelin/contracts/token/ERC721/IERC721Receiver.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {UUPSUpgradeable} from "@openzeppelin/contracts/proxy/utils/UUPSUpgradeable.sol";

import {IEncumbranceRegistry} from "./interfaces/IEncumbranceRegistry.sol";
import {IKarPassportBridge} from "./interfaces/IKarPassportBridge.sol";
import {IKarPassportEncumbrance} from "./interfaces/IKarPassportEncumbrance.sol";
import {AscendingHoldLib} from "./lib/AscendingHoldLib.sol";
import {AscendingOpenLib} from "./lib/AscendingOpenLib.sol";
import {AscendingTypes} from "./lib/AscendingTypes.sol";
import {BondedChallenge} from "./lib/BondedChallenge.sol";
import {ConsignmentBase} from "./lib/ConsignmentBase.sol";
import {Erc20Admission} from "./lib/Erc20Admission.sol";

interface IKarProActive {
    function isActiveVerifier(address account) external view returns (bool);
}

/**
 * @title AscendingConsignment
 * @notice Ascending (auction) selling mode: BINDING, HELD, settlement challenge, two-phase reversal.
 *
 * @dev Spec: docs/contracts/SPEC.md §I.5 (ascending lifecycle; commerce C4, G1, G3, G4).
 *      Settlement challenge is BondedChallenge — this contract supplies eligibility, exclusions,
 *      forfeit recipient, and the four handlers only. No second challenge state machine here.
 *
 *      UUPS; owner = timelock after Nuclear handoff; guardian pauses and may revoke payment tokens (G3).
 *      Pause gates ascending open + bid only — never settle, hold exit, challenge terminals, claims,
 *      or recall. Payment admission is checked at open; in-flight bids pull the snapshotted asset
 *      without re-checking the live registry after soft revoke.
 *
 *      Hold lifecycle and open/terms snapshot live in linked libraries (AscendingHoldLib /
 *      AscendingOpenLib) via DELEGATECALL — same storage owner as this mode. Bid stays here.
 */
contract AscendingConsignment is
    ConsignmentBase,
    BondedChallenge,
    UUPSUpgradeable,
    IERC721Receiver,
    IKarPassportEncumbrance
{
    using SafeERC20 for IERC20;

    string public constant VERSION = "2.5.0-rc.1";

    uint256 internal constant _BPS = 10_000;
    /// @dev KarPassport.Status.VERIFIED — ascending open requires verified readiness at the mode.
    uint8 private constant _PASSPORT_VERIFIED = 1;

    /// @dev Model constants (SPEC §I.13.10 tier 1) — identical on every chain; change by redeploy only.
    uint40 public constant MIN_DURATION = 3 days;
    uint40 public constant MAX_DURATION = 30 days;
    uint40 public constant EXTENSION_WINDOW = 15 minutes;
    uint16 public constant MIN_INCREMENT_BPS = 300;
    uint40 public constant MIN_PROTECTION_WINDOW = 7 days;
    uint40 public constant MAX_PROTECTION_WINDOW = 45 days;
    uint40 public constant ABANDONMENT_WINDOW = 30 days;

    IERC721 public karPassport;
    IKarProActive public karProStaking;
    /// @dev Settlement challenge bond (exact match at open). Captured into Challenge at open (SPEC §I.5 commerce G1).
    uint256 private _challengeBond;

    /// @notice Complete live auction-rule set (constants + governance bond).
    struct AuctionRules {
        uint40 minDuration;
        uint40 maxDuration;
        uint40 extensionWindow;
        uint16 minIncrementBps;
        uint40 minProtectionWindow;
        uint40 maxProtectionWindow;
        uint40 abandonmentWindow;
        uint256 challengeBond;
    }

    mapping(uint256 tokenId => AscendingTypes.AuctionTerms) internal _auction;
    mapping(uint256 tokenId => AscendingTypes.Hold) internal _holds;

    mapping(address => bool) public paymentTokenEnabled;

    /// @dev ClaimablePayouts / BondedChallenge / ConsignmentBase own their gaps. Child reserve.
    uint256[55] private __gap;

    error AscendingOpenPath();
    error TermsFixed();
    error NotActiveVerifier();
    error BadDuration();
    error ProtectionOutOfBounds();
    error BadConfig();
    error BadReserve();
    error BidFromSeller();
    error BidFromAgent();
    error BidTooLow();
    error NotBinding();
    error AuctionEnded();
    error AuctionNotEnded();
    error NoHold();
    error HoldNotReady();
    error NotHoldBuyer();
    error ReversalPending();
    error NoReversalPending();
    error AbandonmentNotReady();
    error ProtectionElapsed();
    error SettlementPending();
    error PaymentTokenNotSupported();
    error DirectEthNotAccepted();
    /// @dev ERC-20 pull delivered a different amount than requested (e.g. fee-on-transfer).
    error ShortDelivery();
    error NotPassportHolder();
    /// @dev Ascending open requires `passportStatus == VERIFIED` (FixedPrice does not).
    error PassportNotVerified();

    event AuctionRulesSet(
        uint40 minDuration,
        uint40 maxDuration,
        uint40 extensionWindow,
        uint16 minIncrementBps,
        uint40 minProtectionWindow,
        uint40 maxProtectionWindow,
        uint40 abandonmentWindow,
        uint256 challengeBond
    );
    event PaymentTokenApproved(address indexed token);
    event PaymentTokenRevoked(address indexed token);
    event BidPlaced(uint256 indexed tokenId, address indexed bidder, uint128 amount, uint40 endsAt);
    event BidRefunded(uint256 indexed tokenId, address indexed bidder, address asset, uint128 amount);
    event Settled(uint256 indexed tokenId, address indexed buyer, uint128 gross, uint64 protectionEndsAt);
    event ReceiptConfirmed(uint256 indexed tokenId, address indexed buyer);
    event FundsReleased(uint256 indexed tokenId, address indexed buyer);
    event ReversalStarted(uint256 indexed tokenId, address indexed buyer, uint64 abandonmentDeadline);
    event ReversalCompleted(uint256 indexed tokenId, address indexed buyer);
    event ReversalAbandoned(uint256 indexed tokenId, address indexed buyer);
    event AscendingTermsSnapshotted(
        uint256 indexed tokenId,
        uint40 duration,
        uint40 extensionWindow,
        uint40 protectionWindow,
        uint40 abandonmentWindow,
        uint16 minIncrementBps,
        uint128 reserve
    );

    /// @custom:oz-upgrades-unsafe-allow constructor
    constructor() {
        _disableInitializers();
    }

    function initialize(
        address passport_,
        address karProStaking_,
        address platformRecipient_,
        uint256 feeBps_,
        address forfeitRecipient_,
        uint256 challengeBond_,
        uint256 challengeWindow_,
        address initialOwner_,
        address guardian_
    ) external initializer {
        if (passport_ == address(0) || karProStaking_ == address(0) || forfeitRecipient_ == address(0)) {
            revert ZeroAddress();
        }
        if (challengeBond_ == 0) revert BadConfig();
        AscendingOpenLib.requireAuctionRules(
            MIN_DURATION,
            MAX_DURATION,
            EXTENSION_WINDOW,
            MIN_INCREMENT_BPS,
            MIN_PROTECTION_WINDOW,
            MAX_PROTECTION_WINDOW,
            ABANDONMENT_WINDOW,
            challengeBond_,
            _BPS
        );

        __ConsignmentBase_init(platformRecipient_, feeBps_, initialOwner_, guardian_);
        _configureBondedChallenge(forfeitRecipient_, challengeWindow_);

        karPassport = IERC721(passport_);
        karProStaking = IKarProActive(karProStaking_);
        _challengeBond = challengeBond_;

        emit AuctionRulesSet(
            MIN_DURATION,
            MAX_DURATION,
            EXTENSION_WINDOW,
            MIN_INCREMENT_BPS,
            MIN_PROTECTION_WINDOW,
            MAX_PROTECTION_WINDOW,
            ABANDONMENT_WINDOW,
            challengeBond_
        );
    }

    // ---- Admin ----

    /// @notice Replace the live settlement challenge bond (future opens / challenges only).
    function setChallengeBond(uint256 challengeBond_) external onlyOwner {
        AscendingOpenLib.requireAuctionRules(
            MIN_DURATION,
            MAX_DURATION,
            EXTENSION_WINDOW,
            MIN_INCREMENT_BPS,
            MIN_PROTECTION_WINDOW,
            MAX_PROTECTION_WINDOW,
            ABANDONMENT_WINDOW,
            challengeBond_,
            _BPS
        );

        _challengeBond = challengeBond_;

        emit AuctionRulesSet(
            MIN_DURATION,
            MAX_DURATION,
            EXTENSION_WINDOW,
            MIN_INCREMENT_BPS,
            MIN_PROTECTION_WINDOW,
            MAX_PROTECTION_WINDOW,
            ABANDONMENT_WINDOW,
            challengeBond_
        );
    }

    function approvePaymentToken(address token) external onlyOwner {
        if (token == address(0)) revert ZeroAddress();
        Erc20Admission.requireConforming(token);
        Erc20Admission.requireDecimals(token);
        paymentTokenEnabled[token] = true;
        emit PaymentTokenApproved(token);
    }

    /// @notice Soft-disable a payment token (G3 reduce-exposure). Guardian or owner.
    /// @dev Open consignments keep bidding/settling; new opens re-check the live flag.
    function revokePaymentToken(address token) external {
        if (msg.sender != guardian && msg.sender != owner()) revert NotGuardianOrOwner();
        paymentTokenEnabled[token] = false;
        emit PaymentTokenRevoked(token);
    }

    // ---- Obligation answers (passport registry will consult this shape next) ----

    /// @inheritdoc IKarPassportEncumbrance
    /// @dev This source alone: unresolved settlement forbids both intents; otherwise allows.
    function may(uint256 tokenId, Intent intent) external view override returns (bool) {
        intent; // both intents share the same forbidding obligation
        return !_hasUnresolvedSettlement(tokenId);
    }

    // ---- Opening (duration term — base signature cannot carry it) ----

    /// @dev Base open without duration is refused; use `openAscendingDirect` / `openAscendingFromMandate`.
    function openDirect(uint256, Denomination calldata, address, uint128) external pure override {
        revert AscendingOpenPath();
    }

    function openFromMandate(uint256, Denomination calldata, uint128) external pure override {
        revert AscendingOpenPath();
    }

    function openAscendingDirect(
        uint256 tokenId,
        address asset,
        uint128 reserve,
        uint40 duration,
        uint40 protectionWindow_
    ) external nonReentrant {
        _requireNotPaused();
        address owner_ = passportOwner(tokenId);
        if (owner_ != msg.sender) revert NotPassportOwner();
        Denomination memory denom = Denomination(DenominationKind.Asset, bytes32(0));
        _requireModeOpen(tokenId, owner_, denom, asset);
        _requireCanOpen(tokenId, owner_);
        _requireVerifiedPassport(tokenId);
        AscendingOpenLib.requireAuctionOpenParams(
            reserve,
            duration,
            protectionWindow_,
            asset,
            MIN_DURATION,
            MAX_DURATION,
            MIN_PROTECTION_WINDOW,
            MAX_PROTECTION_WINDOW,
            asset == address(0) || paymentTokenEnabled[asset]
        );

        _takeCustody(tokenId, owner_);
        _writeOpen({
            tokenId: tokenId,
            seller: owner_,
            agent: address(0),
            asset: asset,
            denomination: denom,
            floor: 0,
            compensation: Compensation(CompensationForm.Margin, 0),
            price: reserve
        });
        AscendingOpenLib.writeAuctionTerms(
            _auction,
            tokenId,
            duration,
            protectionWindow_,
            EXTENSION_WINDOW,
            ABANDONMENT_WINDOW,
            MIN_INCREMENT_BPS,
            reserve
        );
    }

    function openAscendingFromMandate(
        uint256 tokenId,
        uint128 reserve,
        uint40 duration,
        uint40 protectionWindow_
    ) external nonReentrant {
        _requireNotPaused();
        Denomination memory denom = Denomination(DenominationKind.Asset, bytes32(0));
        MandateRecord memory m = _requireMandateAllowsOpen(tokenId, denom);
        _requireAgentCaller(m.agent);
        address owner_ = passportOwner(tokenId);
        _requireModeOpen(tokenId, m.agent, m.denomination, m.asset);
        _requireCanOpen(tokenId, owner_);
        _requireVerifiedPassport(tokenId);
        AscendingOpenLib.requireAuctionOpenParams(
            reserve,
            duration,
            protectionWindow_,
            m.asset,
            MIN_DURATION,
            MAX_DURATION,
            MIN_PROTECTION_WINDOW,
            MAX_PROTECTION_WINDOW,
            m.asset == address(0) || paymentTokenEnabled[m.asset]
        );
        _requireAgentedPriceMeetsFloor(reserve, m.floor, m.compensation, platformFeeBps);

        _takeCustody(tokenId, owner_);
        _writeOpen({
            tokenId: tokenId,
            seller: owner_,
            agent: m.agent,
            asset: m.asset,
            denomination: m.denomination,
            floor: m.floor,
            compensation: m.compensation,
            price: reserve
        });
        AscendingOpenLib.writeAuctionTerms(
            _auction,
            tokenId,
            duration,
            protectionWindow_,
            EXTENSION_WINDOW,
            ABANDONMENT_WINDOW,
            MIN_INCREMENT_BPS,
            reserve
        );
    }

    // ---- Bidding (stays on the mode — avoid DELEGATECALL on every bid) ----

    function bid(uint256 tokenId, uint128 amount) external payable nonReentrant {
        _requireNotPaused();
        if (_holds[tokenId].buyer != address(0)) revert SettlementPending();
        if (!_isOfferedActionable(tokenId) && !_isBinding(tokenId)) revert NotOffered();

        Consignment storage c = _consignments[tokenId];
        if (msg.sender == c.seller) revert BidFromSeller();
        if (msg.sender == c.agent) revert BidFromAgent();

        AscendingTypes.AuctionTerms storage a = _auction[tokenId];
        if (a.endsAt != 0 && block.timestamp >= a.endsAt) revert AuctionEnded();

        if (a.highestBidder == address(0)) {
            if (amount < c.price) revert BidTooLow();
        } else {
            uint256 minNext = uint256(a.highestBid) + (uint256(a.highestBid) * a.minIncrementBps) / _BPS;
            if (uint256(amount) < minNext || amount <= a.highestBid) revert BidTooLow();
        }

        _pullBid(c.asset, amount);

        address prev = a.highestBidder;
        uint128 prevAmt = a.highestBid;

        if (prev == address(0)) {
            _enterCommittedNotOffered(tokenId);
            a.endsAt = uint40(block.timestamp + a.duration);
        }

        a.highestBidder = msg.sender;
        a.highestBid = amount;
        _applyExtension(a);
        emit BidPlaced(tokenId, msg.sender, amount, a.endsAt);

        if (prev != address(0)) {
            _refundBid(tokenId, prev, c.asset, prevAmt);
        }
    }

    // ---- Settlement (B1 single exit / B2 non-callback delivery) ----

    /// @dev `transferFrom` (not safe): buyer self-selected by a fully escrowed bid (B2).
    function settle(uint256 tokenId) external nonReentrant {
        AscendingHoldLib.settle(_auction, _holds, karPassport, tokenId, _isBinding(tokenId));
    }

    function confirmReceipt(uint256 tokenId) external nonReentrant {
        (address buyer, uint128 gross) =
            AscendingHoldLib.clearHoldForConfirm(_holds, tokenId, msg.sender, _isChallengeActive(tokenId));
        _paySplit(tokenId, gross, CloseReason.HoldReleased);
        emit ReceiptConfirmed(tokenId, buyer);
    }

    function releaseFunds(uint256 tokenId) external nonReentrant {
        (address buyer, uint128 gross) =
            AscendingHoldLib.clearHoldForRelease(_holds, tokenId, _isChallengeActive(tokenId));
        _paySplit(tokenId, gross, CloseReason.HoldReleased);
        emit FundsReleased(tokenId, buyer);
    }

    /// @notice Buyer returns the passport after an upheld challenge and is paid the settled amount.
    /// @dev Bond already routed to the buyer by BondedChallenge on uphold (library sequencing).
    function completeReversal(uint256 tokenId) external nonReentrant {
        (address buyer, uint128 gross) =
            AscendingHoldLib.prepareCompleteReversal(_holds, karPassport, tokenId, msg.sender);
        address asset = _consignments[tokenId].asset;

        if (asset == address(0)) {
            _payNative(buyer, gross);
        } else {
            _payErc20(asset, buyer, gross);
        }

        _terminateToOwner(tokenId, CloseReason.ReversalCompleted);
        emit ReversalCompleted(tokenId, buyer);
    }

    /// @notice After the abandonment deadline, pay the seller as though the challenge had failed (CH5).
    function abandonReversal(uint256 tokenId) external nonReentrant {
        (address buyer, uint128 gross) = AscendingHoldLib.clearHoldForAbandon(_holds, tokenId);
        _paySplit(tokenId, gross, CloseReason.ReversalAbandoned);
        emit ReversalAbandoned(tokenId, buyer);
    }

    // ---- Settlement challenge (BondedChallenge instance) ----

    function open(uint256 subjectId) public payable override nonReentrant {
        AscendingHoldLib.freezeForChallenge(_holds, subjectId);
        _openChallenge(subjectId, msg.sender, msg.value);
    }

    function isEligibleChallenger(uint256 subjectId, address challenger) internal view override returns (bool) {
        AscendingTypes.Hold storage h = _holds[subjectId];
        return h.buyer != address(0) && challenger == h.buyer && !h.reversalPending;
    }

    function isQualifiedJudge(uint256, address judge_) internal view override returns (bool) {
        return karProStaking.isActiveVerifier(judge_);
    }

    function _requiredBondAmount() internal view override returns (uint256) {
        return _challengeBond;
    }

    function isExcludedJudge(uint256 subjectId, address /*challenger*/, address judge_)
        internal
        view
        override
        returns (bool)
    {
        Consignment storage c = _consignments[subjectId];
        AscendingTypes.Hold storage h = _holds[subjectId];
        return judge_ == h.buyer || judge_ == c.seller || (c.agent != address(0) && judge_ == c.agent);
    }

    function _onUpheld(
        uint256 subjectId,
        address, /*challenger*/
        address, /*judgeCaller*/
        address, /*bondRecipient*/
        uint256, /*openedAt*/
        uint256, /*windowDuration_*/
        uint256 /*bondAmount_*/
    ) internal override {
        AscendingHoldLib.onUpheld(_holds, subjectId);
    }

    function _onRejected(
        uint256 subjectId,
        address, /*challenger*/
        address, /*judgeCaller*/
        address, /*bondRecipient*/
        uint256, /*openedAt*/
        uint256, /*windowDuration_*/
        uint256 /*bondAmount_*/
    ) internal override {
        uint128 gross = AscendingHoldLib.clearHoldForChallengeTerminal(_holds, subjectId);
        _paySplit(subjectId, gross, CloseReason.HoldReleased);
    }

    function _onExpired(
        uint256 subjectId,
        address, /*challenger*/
        address, /*bondRecipient*/
        uint256, /*openedAt*/
        uint256, /*windowDuration_*/
        uint256 /*bondAmount_*/
    ) internal override {
        uint128 gross = AscendingHoldLib.clearHoldForChallengeTerminal(_holds, subjectId);
        _paySplit(subjectId, gross, CloseReason.HoldReleased);
    }

    function _onWithdrawn(
        uint256 subjectId,
        address, /*challenger*/
        address, /*bondRecipient*/
        uint256, /*openedAt*/
        uint256, /*windowDuration_*/
        uint256 /*bondAmount_*/
    ) internal override {
        AscendingHoldLib.onWithdrawn(_holds, subjectId);
    }

    // ---- Views ----

    function auctionEndsAt(uint256 tokenId) external view returns (uint40) {
        return _auction[tokenId].endsAt;
    }

    function auctionHighestBid(uint256 tokenId) external view returns (uint128) {
        return _auction[tokenId].highestBid;
    }

    function auctionHighestBidder(uint256 tokenId) external view returns (address) {
        return _auction[tokenId].highestBidder;
    }

    function auctionDuration(uint256 tokenId) external view returns (uint40) {
        return _auction[tokenId].duration;
    }

    function auctionExtensionWindow(uint256 tokenId) external view returns (uint40) {
        return _auction[tokenId].extensionWindow;
    }

    function auctionProtectionWindow(uint256 tokenId) external view returns (uint40) {
        return _auction[tokenId].protectionWindow;
    }

    function auctionAbandonmentWindow(uint256 tokenId) external view returns (uint40) {
        return _auction[tokenId].abandonmentWindow;
    }

    function auctionMinIncrementBps(uint256 tokenId) external view returns (uint16) {
        return _auction[tokenId].minIncrementBps;
    }

    /// @notice Live auction-rule set (model constants + governance bond; lot snapshots are separate views).
    /// @dev Protection fields are opener bounds only — lot hold length is `auctionProtectionWindow(tokenId)`.
    function auctionRules() external view returns (AuctionRules memory) {
        return AuctionRules({
            minDuration: MIN_DURATION,
            maxDuration: MAX_DURATION,
            extensionWindow: EXTENSION_WINDOW,
            minIncrementBps: MIN_INCREMENT_BPS,
            minProtectionWindow: MIN_PROTECTION_WINDOW,
            maxProtectionWindow: MAX_PROTECTION_WINDOW,
            abandonmentWindow: ABANDONMENT_WINDOW,
            challengeBond: _challengeBond
        });
    }

    function holdBuyer(uint256 tokenId) external view returns (address) {
        return _holds[tokenId].buyer;
    }

    function holdGross(uint256 tokenId) external view returns (uint128) {
        return _holds[tokenId].gross;
    }

    function holdProtectionEndsAt(uint256 tokenId) external view returns (uint64) {
        return _holds[tokenId].protectionEndsAt;
    }

    function holdFrozenRemaining(uint256 tokenId) external view returns (uint64) {
        return _holds[tokenId].frozenRemaining;
    }

    function holdReversalPending(uint256 tokenId) external view returns (bool) {
        return _holds[tokenId].reversalPending;
    }

    function holdAbandonmentDeadline(uint256 tokenId) external view returns (uint64) {
        return _holds[tokenId].abandonmentDeadline;
    }

    function holdAbandonmentWindow(uint256 tokenId) external view returns (uint40) {
        return _holds[tokenId].abandonmentWindow;
    }

    function isBinding(uint256 tokenId) external view returns (bool) {
        return _isBinding(tokenId);
    }

    function hasUnresolvedSettlement(uint256 tokenId) external view returns (bool) {
        return _hasUnresolvedSettlement(tokenId);
    }

    // ---- Instance hooks ----

    function _requireModeOpen(
        uint256, /*tokenId*/
        address runner,
        Denomination memory denomination,
        address asset
    ) internal view override {
        denomination;
        if (!karProStaking.isActiveVerifier(runner)) revert NotActiveVerifier();
        if (asset != address(0) && !paymentTokenEnabled[asset]) revert PaymentTokenNotSupported();
    }

    /// @dev C4: terms including reserve are fixed at creation.
    function setPrice(uint256, uint128) external pure override {
        revert TermsFixed();
    }

    function isEscrowApproved(uint256 tokenId, address owner_) internal view override returns (bool) {
        return karPassport.getApproved(tokenId) == address(this) || karPassport.isApprovedForAll(owner_, address(this));
    }

    function passportOwner(uint256 tokenId) internal view override returns (address) {
        return karPassport.ownerOf(tokenId);
    }

    function _may(uint256 tokenId, IKarPassportEncumbrance.Intent intent) internal view override returns (bool) {
        return IKarPassportEncumbrance(address(karPassport)).may(tokenId, intent);
    }

    /// @dev Ascending-only readiness: VERIFIED at open. Mandate grant stays status-free on passport.
    function _requireVerifiedPassport(uint256 tokenId) internal view {
        if (IKarPassportBridge(address(karPassport)).passportStatus(tokenId) != _PASSPORT_VERIFIED) {
            revert PassportNotVerified();
        }
    }

    function _isSelfEncumbranceSource() internal view override returns (bool) {
        return IEncumbranceRegistry(address(karPassport)).isEncumbranceSource(address(this));
    }

    function _takeCustody(uint256 tokenId, address from) internal override {
        karPassport.transferFrom(from, address(this), tokenId);
    }

    function _releaseCustody(uint256 tokenId, address to) internal override {
        karPassport.transferFrom(address(this), to, tokenId);
    }

    function onERC721Received(address, address, uint256, bytes calldata) external pure override returns (bytes4) {
        return IERC721Receiver.onERC721Received.selector;
    }

    receive() external payable {
        revert DirectEthNotAccepted();
    }

    // ---- UUPS ----

    function _authorizeUpgrade(address) internal view override onlyOwner {}

    // ---- Internals ----

    function _isBinding(uint256 tokenId) private view returns (bool) {
        return _phase[tokenId] == Phase.Offered && _committedNotOffered[tokenId] && _holds[tokenId].buyer == address(0);
    }

    function _hasUnresolvedSettlement(uint256 tokenId) private view returns (bool) {
        return _holds[tokenId].buyer != address(0);
    }

    function _applyExtension(AscendingTypes.AuctionTerms storage a) private {
        if (a.endsAt == 0) return;
        if (block.timestamp + a.extensionWindow >= a.endsAt) {
            uint40 extended = uint40(block.timestamp + a.extensionWindow);
            if (extended > a.endsAt) a.endsAt = extended;
        }
    }

    function _pullBid(address asset, uint128 amount) private {
        if (asset == address(0)) {
            if (msg.value != amount) revert WrongValue();
        } else {
            if (msg.value != 0) revert DirectEthNotAccepted();
            // Measure delivery: fee-on-transfer would otherwise record `amount` while holding less.
            IERC20 token = IERC20(asset);
            uint256 balanceBefore = token.balanceOf(address(this));
            token.safeTransferFrom(msg.sender, address(this), amount);
            if (token.balanceOf(address(this)) - balanceBefore != amount) revert ShortDelivery();
        }
    }

    function _refundBid(uint256 tokenId, address to, address asset, uint128 amount) private {
        if (asset == address(0)) {
            _payNative(to, amount);
        } else {
            _payErc20(asset, to, amount);
        }
        emit BidRefunded(tokenId, to, asset, amount);
    }
}
