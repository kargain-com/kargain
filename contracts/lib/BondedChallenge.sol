// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {ClaimablePayouts} from "./ClaimablePayouts.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";

/**
 * @title BondedChallenge
 * @notice Native ETH bonded challenge primitive with CH1–CH6 mechanics.
 *
 * @dev Spec: docs/contracts/SPEC.md §I.5 (bonded challenge / G1 window capture).
 *      Phase is derived inside the primitive from (openedAt + captured window).
 *      Routing happens inside the primitive; instance handlers run after routing and after state clear.
 *      Bond amount is asked of the instance at open and captured into Challenge (SPEC §I.5 commerce G1 entry freeze).
 *
 *      Config is one-shot via `_configureBondedChallenge` (KarPassport ctor or UUPS initialize).
 *      Unconfigured open is inexpressible: `_openChallenge` reverts `ChallengeNotConfigured`.
 */
abstract contract BondedChallenge is ClaimablePayouts, ReentrancyGuard {
    enum JudgeOutcome {
        Upheld,
        Rejected
    }

    struct Challenge {
        uint256 openedAt;
        uint256 windowDuration;
        address challenger;
        uint256 bondAmount;
    }

    mapping(uint256 => Challenge) internal challenges;

    address public forfeitRecipient;
    uint256 public windowDuration;
    bool private _bondedChallengeConfigured;

    /// @notice Sum of bonds held in active challenges (rescue accounting).
    uint256 public totalLockedBonds;

    /// @dev Used slots above = 5; reserve to 50.
    uint256[45] private __gap;

    error DisputeActive();
    error NoActiveDispute();
    error NotDisputeOpener();
    error DisputeWindowElapsed();
    error DisputeWindowActive();
    error CannotResolveOwnDispute();
    error WrongValue();
    error NotEligibleChallenger();
    error NotQualifiedJudge();
    error CannotRouteBondToJudge();

    error ZeroForfeitRecipient();
    error ZeroChallengeWindow();
    error ChallengeAlreadyConfigured();
    error ChallengeNotConfigured();

    /// @notice Challenge opened. Instance = emitting contract (passport vs ascending).
    event ChallengeOpened(
        uint256 indexed subjectId,
        address indexed challenger,
        uint256 bondAmount,
        uint256 windowDuration,
        uint256 openedAt
    );
    event ChallengeWithdrawn(
        uint256 indexed subjectId,
        address indexed challenger,
        uint256 bondAmount,
        uint256 windowDuration,
        uint256 openedAt
    );
    event ChallengeJudged(
        uint256 indexed subjectId,
        address indexed challenger,
        address indexed judge,
        JudgeOutcome outcome,
        address bondRecipient,
        uint256 bondAmount,
        uint256 windowDuration,
        uint256 openedAt
    );
    event ChallengeConcluded(
        uint256 indexed subjectId,
        address indexed challenger,
        address bondRecipient,
        uint256 bondAmount,
        uint256 windowDuration,
        uint256 openedAt
    );

    /// @dev One-shot. Call from child constructor (non-upgradeable) or initialize (UUPS).
    function _configureBondedChallenge(address forfeitRecipient_, uint256 windowDuration_) internal {
        if (_bondedChallengeConfigured) revert ChallengeAlreadyConfigured();
        if (forfeitRecipient_ == address(0)) revert ZeroForfeitRecipient();
        if (windowDuration_ == 0) revert ZeroChallengeWindow();
        forfeitRecipient = forfeitRecipient_;
        windowDuration = windowDuration_;
        _bondedChallengeConfigured = true;
    }

    // ---- Views (owned-state introspection for test + derived handlers) ----

    function challengeOpenedAt(uint256 subjectId) public view returns (uint256) {
        return challenges[subjectId].openedAt;
    }

    function challengeWindowDuration(uint256 subjectId) public view returns (uint256) {
        return challenges[subjectId].windowDuration;
    }

    function challengeChallenger(uint256 subjectId) public view returns (address) {
        return challenges[subjectId].challenger;
    }

    function challengeBondAmount(uint256 subjectId) public view returns (uint256) {
        return challenges[subjectId].bondAmount;
    }

    function _isChallengeActive(uint256 subjectId) internal view returns (bool) {
        return challenges[subjectId].openedAt != 0;
    }

    // ---- Entry points (exactly one entrypoint per actor per phase) ----

    /// @dev External entry. Modes that must mutate state before opening override `open` and call `_openChallenge`
    ///      (nested `nonReentrant` on `super.open` would revert — ReentrancyGuard is shared).
    function open(uint256 subjectId) public payable nonReentrant virtual {
        _openChallenge(subjectId, msg.sender, msg.value);
    }

    function _openChallenge(uint256 subjectId, address challenger, uint256 value) internal {
        if (!_bondedChallengeConfigured) revert ChallengeNotConfigured();
        _requireChallengeActionAllowed(subjectId);
        _requireNoChallenge(subjectId);
        _requireEligibleChallenger(subjectId, challenger);
        _requireBondAmount(value);

        challenges[subjectId] = Challenge({
            openedAt: block.timestamp,
            windowDuration: windowDuration,
            challenger: challenger,
            bondAmount: value
        });
        totalLockedBonds += value;
        emit ChallengeOpened(subjectId, challenger, value, windowDuration, block.timestamp);
    }

    function withdraw(uint256 subjectId) external nonReentrant {
        _requireChallengeActionAllowed(subjectId);
        Challenge memory c = _requireActiveChallenge(subjectId);
        _requireChallenger(c);
        _requireWithinWindow(c);

        // (a) clear state before routing and before terminal handler
        _clearChallengeAccounting(subjectId, c.bondAmount);

        _payBond(c.challenger, address(0), c.bondAmount);
        emit ChallengeWithdrawn(subjectId, c.challenger, c.bondAmount, c.windowDuration, c.openedAt);
        _onWithdrawn(subjectId, c.challenger, c.challenger, c.openedAt, c.windowDuration, c.bondAmount);
    }

    function judge(uint256 subjectId, JudgeOutcome outcome) external nonReentrant {
        _requireChallengeActionAllowed(subjectId);
        Challenge memory c = _requireActiveChallenge(subjectId);
        _requireWithinWindow(c);
        // Exclusion before qualification (SPEC BondedChallenge): a party who is also a professional learns they are
        // a party; a non-party who is not qualified learns they are not a professional.
        _requireNotExcludedJudge(subjectId, c);
        _requireQualifiedJudge(subjectId);

        address judgeCaller = msg.sender;
        address bondRecipient = outcome == JudgeOutcome.Upheld ? c.challenger : forfeitRecipient;

        // (a) clear state before routing and before terminal handler
        _clearChallengeAccounting(subjectId, c.bondAmount);

        _payBond(bondRecipient, judgeCaller, c.bondAmount);
        emit ChallengeJudged(
            subjectId,
            c.challenger,
            judgeCaller,
            outcome,
            bondRecipient,
            c.bondAmount,
            c.windowDuration,
            c.openedAt
        );

        if (outcome == JudgeOutcome.Upheld) {
            _onUpheld(
                subjectId,
                c.challenger,
                judgeCaller,
                bondRecipient,
                c.openedAt,
                c.windowDuration,
                c.bondAmount
            );
        } else {
            _onRejected(
                subjectId,
                c.challenger,
                judgeCaller,
                bondRecipient,
                c.openedAt,
                c.windowDuration,
                c.bondAmount
            );
        }
    }

    function conclude(uint256 subjectId) external nonReentrant {
        _requireChallengeActionAllowed(subjectId);
        Challenge memory c = _requireActiveChallenge(subjectId);
        _requireAfterWindow(c);

        // (a) clear state before routing and before terminal handler
        _clearChallengeAccounting(subjectId, c.bondAmount);

        _payBond(forfeitRecipient, address(0), c.bondAmount);
        emit ChallengeConcluded(
            subjectId, c.challenger, forfeitRecipient, c.bondAmount, c.windowDuration, c.openedAt
        );
        _onExpired(subjectId, c.challenger, forfeitRecipient, c.openedAt, c.windowDuration, c.bondAmount);
    }

    function _clearChallengeAccounting(uint256 subjectId, uint256 bondAmount_) private {
        delete challenges[subjectId];
        totalLockedBonds -= bondAmount_;
    }

    // ---- Phase checks (single revert sites per error name) ----

    function _requireNoChallenge(uint256 subjectId) internal view {
        if (_isChallengeActive(subjectId)) revert DisputeActive();
    }

    function _requireActiveChallenge(uint256 subjectId) internal view returns (Challenge memory c) {
        c = challenges[subjectId];
        if (c.openedAt == 0) revert NoActiveDispute();
    }

    function _requireEligibleChallenger(uint256 subjectId, address challenger) internal view {
        if (!isEligibleChallenger(subjectId, challenger)) revert NotEligibleChallenger();
    }

    function _requireBondAmount(uint256 amount) internal view {
        if (amount != _requiredBondAmount()) revert WrongValue();
    }

    function _requireChallenger(Challenge memory c) internal view {
        if (c.challenger != msg.sender) revert NotDisputeOpener();
    }

    function _requireWithinWindow(Challenge memory c) internal view {
        if (block.timestamp >= c.openedAt + c.windowDuration) revert DisputeWindowElapsed();
    }

    function _requireAfterWindow(Challenge memory c) internal view {
        if (block.timestamp < c.openedAt + c.windowDuration) revert DisputeWindowActive();
    }

    function _requireNotExcludedJudge(uint256 subjectId, Challenge memory c) internal view {
        if (isExcludedJudge(subjectId, c.challenger, msg.sender)) revert CannotResolveOwnDispute();
    }

    function _requireQualifiedJudge(uint256 subjectId) internal view {
        if (!isQualifiedJudge(subjectId, msg.sender)) revert NotQualifiedJudge();
    }

    // ---- Routing ----

    function _payBond(
        address recipient,
        address judgeCaller,
        uint256 amount
    ) internal {
        if (recipient == judgeCaller) revert CannotRouteBondToJudge();
        _payNative(recipient, amount);
    }

    // ---- Instance hooks ----

    /// @dev Instance supplies the live bond amount; captured into Challenge at open.
    function _requiredBondAmount() internal view virtual returns (uint256);

    /// @dev Custody / domain gate before any challenge action (passport freeze). Default no-op.
    function _requireChallengeActionAllowed(uint256 subjectId) internal view virtual {}

    function isEligibleChallenger(uint256 subjectId, address challenger) internal view virtual returns (bool);

    /// @dev Qualification: may this address judge anything (instance supplies the professional test).
    function isQualifiedJudge(uint256 subjectId, address judge) internal view virtual returns (bool);

    /// @dev Exclusion: may this address judge *this* dispute (parties to the subject).
    function isExcludedJudge(uint256 subjectId, address challenger, address judge) internal view virtual returns (bool);

    function _onUpheld(
        uint256 subjectId,
        address challenger,
        address judgeCaller,
        address bondRecipient,
        uint256 openedAt,
        uint256 windowDuration,
        uint256 bondAmount_
    ) internal virtual;

    function _onRejected(
        uint256 subjectId,
        address challenger,
        address judgeCaller,
        address bondRecipient,
        uint256 openedAt,
        uint256 windowDuration,
        uint256 bondAmount_
    ) internal virtual;

    function _onExpired(
        uint256 subjectId,
        address challenger,
        address bondRecipient,
        uint256 openedAt,
        uint256 windowDuration,
        uint256 bondAmount_
    ) internal virtual;

    function _onWithdrawn(
        uint256 subjectId,
        address challenger,
        address bondRecipient,
        uint256 openedAt,
        uint256 windowDuration,
        uint256 bondAmount_
    ) internal virtual;
}
