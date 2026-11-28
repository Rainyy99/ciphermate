// SPDX-License-Identifier: BSD-3-Clause-Clear
pragma solidity ^0.8.24;

import { FHE, euint8, euint32 } from "@fhevm/solidity/lib/FHE.sol";
import { ZamaEthereumConfig } from "@fhevm/solidity/config/ZamaConfig.sol";

/// @title CipherMate — FINAL contract draft (fixes BUGTEST-01 findings)
/// @notice Multi-round encrypted bot-profile contract for CipherMate.
///         Each round rolls an encrypted seed + tier roll on-chain (FHE.rand).
///         ONLY the fixed house address (bot backend, set once in the
///         constructor) may user-decrypt a profile while its round is Active.
///         At round end the profile becomes publicly decryptable and the
///         reveal is locked on-chain via FHE.checkSignatures.
///
/// @dev How this draft answers BUGTEST-01 (see FIX-01-CONTRACT.md):
///      B1 (house hijack)   — house is an immutable constructor identity;
///                            startRound takes NO house parameter, and only
///                            the house may start rounds. Constructor rejects
///                            house == address(0) (also fixes P1).
///      B2 (force-reveal)   — explicit per-round phase machine
///                            None -> Active -> Ended -> Revealed (+ Aborted).
///                            endRound requires phase Active AND caller is the
///                            round's player or the house. Third parties can
///                            only close a round via forceEndRound, and only
///                            AFTER the round deadline (also fixes P4).
///      B3 (grinding/abort) — every round is bound on-chain to
///                            (roundId, player, puzzleId) before the roll, a
///                            player cannot open a new round while their
///                            previous round is non-terminal, and aborting a
///                            round is a permanent public record (status +
///                            event + counters). See the honest limit below.
///      P2/P3               — endRound and finalizeReveal both have explicit
///                            phase gates; no transition can repeat or run
///                            after Revealed.
///      P5                  — rounds live in a mapping keyed by roundId; the
///                            contract is multi-round, not one-shot.
///
/// @dev HONEST LIMIT (B3): a house/operator that controls startRound can
///      always refuse to play a round it dislikes — no contract can force an
///      off-chain bot to move. What this contract DOES guarantee is that such
///      behaviour can no longer be silent: every rolled round exists on-chain
///      forever, and discarding it requires a recorded abort (or a public
///      timeout force-end), so discard patterns are publicly auditable from
///      events and counters. The seed of an aborted round is never made
///      publicly decryptable by the abort path.
contract CipherMate is ZamaEthereumConfig {
    enum Phase {
        None,
        Active,
        Ended,
        Revealed,
        Aborted
    }

    struct Round {
        address player;
        uint256 puzzleId;
        euint32 seed;
        euint8 tierRoll; // 0..3 (bounded rand requires a power-of-2 bound)
        Phase phase;
        uint64 deadline;
        uint32 clearSeed;
        uint8 clearTierRoll;
    }

    /// @notice Fixed house (bot backend) identity. Set once at deployment,
    ///         can never be changed or supplied per-round. (B1)
    address public immutable house;

    /// @notice Round lifetime after which anyone may force-end an orphaned
    ///         round (timeout recovery, P4). Set at deployment.
    uint256 public immutable roundDuration;

    uint256 public roundCount;
    uint256 public totalAborted;

    mapping(uint256 roundId => Round) private _rounds;
    /// @notice The latest round opened for a player (0 = none). A player may
    ///         only open a new round once this round is terminal. (B3)
    mapping(address player => uint256 roundId) public currentRoundOf;
    mapping(address player => uint256 count) public abortsOf;

    event RoundStarted(uint256 indexed roundId, address indexed player, uint256 puzzleId, uint64 deadline);
    event RevealRequested(uint256 indexed roundId, address indexed caller);
    event RoundForceEnded(uint256 indexed roundId, address indexed caller);
    event RoundAborted(uint256 indexed roundId, address indexed caller);
    event Revealed(uint256 indexed roundId, uint32 clearSeed, uint8 clearTierRoll);

    constructor(address house_, uint256 roundDuration_) {
        require(house_ != address(0), "house is zero address"); // B1 + P1
        require(roundDuration_ > 0, "round duration is zero");
        house = house_;
        roundDuration = roundDuration_;
    }

    // ------------------------------------------------------------------
    // Round lifecycle
    // ------------------------------------------------------------------

    /// @notice Open a new round for `player` on `puzzleId` and roll its
    ///         encrypted bot profile. Only the house (backend session flow)
    ///         may start rounds; the house is NEVER a parameter. (B1)
    /// @dev The player's previous round must be terminal (Revealed/Aborted),
    ///      so a rolled profile can never be silently replaced. (B3)
    function startRound(address player, uint256 puzzleId) external returns (uint256 roundId) {
        require(msg.sender == house, "only house");
        require(player != address(0), "player is zero address");
        uint256 current = currentRoundOf[player];
        if (current != 0) {
            Phase p = _rounds[current].phase;
            require(p == Phase.Revealed || p == Phase.Aborted, "previous round not terminal");
        }

        roundId = ++roundCount;
        Round storage r = _rounds[roundId];
        r.player = player;
        r.puzzleId = puzzleId;
        r.seed = FHE.randEuint32();
        r.tierRoll = FHE.randEuint8(4); // [0,4) — uniform, power-of-2 bound (no %3 bias in-contract)
        FHE.allowThis(r.seed);
        FHE.allowThis(r.tierRoll);
        // House (bot engine) may user-decrypt during the round. Nobody else
        // gets an allow — in particular NOT the player. (ACL preserved from
        // the recon contract, which passed every non-house decrypt test.)
        FHE.allow(r.seed, house);
        FHE.allow(r.tierRoll, house);
        r.phase = Phase.Active;
        r.deadline = uint64(block.timestamp + roundDuration);
        currentRoundOf[player] = roundId;
        emit RoundStarted(roundId, player, puzzleId, r.deadline);
    }

    /// @notice End an Active round through the normal game flow and request
    ///         its public reveal. Caller must be the round's player or the
    ///         house — a third party can NEVER force a mid-round reveal. (B2)
    function endRound(uint256 roundId) external {
        Round storage r = _round(roundId);
        require(r.phase == Phase.Active, "round not active"); // P2: explicit phase gate
        require(msg.sender == r.player || msg.sender == house, "not round player or house");
        _requestReveal(r);
        emit RevealRequested(roundId, msg.sender);
    }

    /// @notice Timeout recovery: ANYONE may close an Active round once its
    ///         deadline has passed, so an orphaned round can always be
    ///         completed publicly instead of locking the profile forever.
    ///         Before the deadline this reverts — it is not a B2 backdoor. (P4)
    function forceEndRound(uint256 roundId) external {
        Round storage r = _round(roundId);
        require(r.phase == Phase.Active, "round not active");
        require(block.timestamp >= r.deadline, "deadline not reached");
        _requestReveal(r);
        emit RoundForceEnded(roundId, msg.sender);
    }

    /// @notice Abort an Active round (player or house). The abort is a
    ///         PERMANENT public record — status, event and counters — and
    ///         the round's profile is NOT made publicly decryptable. (B3)
    function abortRound(uint256 roundId) external {
        Round storage r = _round(roundId);
        require(r.phase == Phase.Active, "round not active");
        require(msg.sender == r.player || msg.sender == house, "not round player or house");
        r.phase = Phase.Aborted;
        totalAborted++;
        abortsOf[r.player]++;
        emit RoundAborted(roundId, msg.sender);
    }

    /// @notice Lock a round's public reveal on-chain. Permissionless BY
    ///         DESIGN (BUGTEST-01 C2): the caller is irrelevant because the
    ///         values are bound to the KMS decryption proof via
    ///         FHE.checkSignatures — nobody can finalize a false reveal.
    ///         Explicit phase gate: only an Ended round can be finalized. (P3)
    function finalizeReveal(
        uint256 roundId,
        uint32 seed_,
        uint8 tierRoll_,
        bytes memory publicDecryptionProof
    ) external {
        Round storage r = _round(roundId);
        require(r.phase == Phase.Ended, "round not ended"); // P3: explicit phase gate
        bytes32[] memory handles = new bytes32[](2);
        handles[0] = FHE.toBytes32(r.seed);
        handles[1] = FHE.toBytes32(r.tierRoll);
        bytes memory abiClear = abi.encode(seed_, tierRoll_);
        FHE.checkSignatures(handles, abiClear, publicDecryptionProof);
        r.clearSeed = seed_;
        r.clearTierRoll = tierRoll_;
        r.phase = Phase.Revealed;
        emit Revealed(roundId, seed_, tierRoll_);
    }

    // ------------------------------------------------------------------
    // Views
    // ------------------------------------------------------------------

    function phaseOf(uint256 roundId) external view returns (Phase) {
        if (roundId == 0 || roundId > roundCount) return Phase.None;
        return _rounds[roundId].phase;
    }

    function getRound(
        uint256 roundId
    )
        external
        view
        returns (address player, uint256 puzzleId, Phase phase, uint64 deadline, uint32 clearSeed, uint8 clearTierRoll)
    {
        Round storage r = _round(roundId);
        return (r.player, r.puzzleId, r.phase, r.deadline, r.clearSeed, r.clearTierRoll);
    }

    function getSeed(uint256 roundId) external view returns (euint32) {
        return _round(roundId).seed;
    }

    function getTierRoll(uint256 roundId) external view returns (euint8) {
        return _round(roundId).tierRoll;
    }

    function isSeedPubliclyDecryptable(uint256 roundId) external view returns (bool) {
        if (roundId == 0 || roundId > roundCount) return false;
        return FHE.isPubliclyDecryptable(_rounds[roundId].seed);
    }

    function isRevealed(uint256 roundId) external view returns (bool) {
        if (roundId == 0 || roundId > roundCount) return false;
        return _rounds[roundId].phase == Phase.Revealed;
    }

    // ------------------------------------------------------------------
    // Internals
    // ------------------------------------------------------------------

    function _round(uint256 roundId) internal view returns (Round storage r) {
        require(roundId != 0 && roundId <= roundCount, "unknown round");
        return _rounds[roundId];
    }

    function _requestReveal(Round storage r) internal {
        r.phase = Phase.Ended;
        FHE.makePubliclyDecryptable(r.seed);
        FHE.makePubliclyDecryptable(r.tierRoll);
    }
}
