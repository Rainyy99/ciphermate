// SPDX-License-Identifier: BSD-3-Clause-Clear
pragma solidity ^0.8.24;

import { FHE, euint8, euint32 } from "@fhevm/solidity/lib/FHE.sol";
import { ZamaEthereumConfig } from "@fhevm/solidity/config/ZamaConfig.sol";

/// @title CipherMateProfile — RECON mini contract (local mock only, NOT for deployment)
/// @notice Rolls an encrypted bot profile (seed + tier roll) on-chain,
///         grants decryption ONLY to a house address during the round,
///         and makes the profile publicly decryptable at round end,
///         with on-chain verification via FHE.checkSignatures.
contract CipherMateProfile is ZamaEthereumConfig {
    euint32 private _seed;
    euint8 private _tierRoll; // 0..3 (bounded rand requires a power-of-2 bound)
    address private _house;
    bool private _started;
    bool private _revealed;

    uint32 public clearSeed;
    uint8 public clearTierRoll;

    event RoundStarted(address house);
    event RevealRequested();
    event Revealed(uint32 clearSeed, uint8 clearTierRoll);

    function startRound(address house) external {
        require(!_started, "already started");
        _seed = FHE.randEuint32();
        _tierRoll = FHE.randEuint8(4); // [0,4)
        FHE.allowThis(_seed);
        FHE.allowThis(_tierRoll);
        // House (bot engine) may user-decrypt during the round. The player gets NO allow.
        FHE.allow(_seed, house);
        FHE.allow(_tierRoll, house);
        _house = house;
        _started = true;
        emit RoundStarted(house);
    }

    function getSeed() external view returns (euint32) {
        return _seed;
    }

    function getTierRoll() external view returns (euint8) {
        return _tierRoll;
    }

    function isSeedPubliclyDecryptable() external view returns (bool) {
        return FHE.isPubliclyDecryptable(_seed);
    }

    function endRound() external {
        require(_started, "not started");
        FHE.makePubliclyDecryptable(_seed);
        FHE.makePubliclyDecryptable(_tierRoll);
        emit RevealRequested();
    }

    function finalizeReveal(uint32 seed_, uint8 tierRoll_, bytes memory publicDecryptionProof) external {
        require(_started && !_revealed, "bad state");
        bytes32[] memory handles = new bytes32[](2);
        handles[0] = FHE.toBytes32(_seed);
        handles[1] = FHE.toBytes32(_tierRoll);
        bytes memory abiClear = abi.encode(seed_, tierRoll_);
        FHE.checkSignatures(handles, abiClear, publicDecryptionProof);
        clearSeed = seed_;
        clearTierRoll = tierRoll_;
        _revealed = true;
        emit Revealed(seed_, tierRoll_);
    }

    function isRevealed() external view returns (bool) {
        return _revealed;
    }
}
