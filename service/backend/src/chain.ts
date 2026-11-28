// Chain adapter: the ONLY boundary between the bot backend and the chain.
//
// The backend never talks to ethers/fhevm directly — it goes through this
// interface, which keeps the HTTP layer testable and makes the trust
// boundary explicit: the adapter holds the house signer; the server layer
// never sees key material.
//
// This phase ships the Hardhat-runtime adapter (mock FHEVM, local). The
// Sepolia adapter is the same shape with the initializeCLIApi() pattern
// from app/scripts/runRoundSepolia.ts — later phase, not this one.

export interface ProfileHandles {
  seed: number;
  tierRoll: number;
}

export interface ChainAdapter {
  /** Initialise the relayer/FHEVM client API (idempotent). */
  init(): Promise<void>;
  /** The house address this adapter signs as. */
  houseAddress(): Promise<string>;
  /**
   * Warmup: perform ONE real userDecrypt before any round needs it, so the
   * first round does not pay the cold-session cost (Sepolia measurement:
   * 225 s cold vs 3.5 s warm — DEPLOY-SEPOLIA-01). Implementation: a
   * dedicated bootstrap round for the house itself (puzzleId 0), decrypted
   * and then aborted — the warmup leaves a public on-chain trace like
   * every other round; it is not hidden.
   * Returns the duration of the decrypt call itself, in ms.
   */
  warmupDecrypt(): Promise<{ decryptMs: number; roundId: number }>;
  /** Start a round on-chain for (player, puzzleId). Returns roundId. */
  startRound(player: string, puzzleId: number): Promise<number>;
  /** House userDecrypt of a round's (seed, tierRoll). House-only by ACL. */
  decryptProfile(roundId: number): Promise<ProfileHandles>;
  /** End an Active round (house game flow) -> phase Ended. */
  endRound(roundId: number): Promise<void>;
  /**
   * Public reveal, sourced from the CONTRACT, never from backend memory:
   * publicDecrypt the round's handles, finalizeReveal on-chain (if not
   * already Revealed), then read the clear values back from the contract.
   */
  publicReveal(roundId: number): Promise<ProfileHandles>;
  /**
   * Public, non-secret chain facts about a round for the frontend's
   * "what the explorer sees" panel: contract address, the round's
   * ciphertext handles (public identifiers — the VALUES stay encrypted),
   * the on-chain phase, and the lifecycle tx hashes this adapter sent.
   * Contains NO profile material: handles are not the plaintext.
   */
  getChainInfo(roundId: number): Promise<RoundChainInfo>;
}

export interface RoundChainInfo {
  contractAddress: string;
  seedHandle: string;
  tierRollHandle: string;
  /** CipherMate Phase enum: 0 None, 1 Active, 2 Ended, 3 Revealed, 4 Aborted */
  phase: number;
  seedPubliclyDecryptable: boolean;
  txHashes: { start?: string; end?: string; finalize?: string; abort?: string };
}

// ---------------------------------------------------------------------------
// Hardhat-runtime adapter (mock FHEVM local — this phase)
// ---------------------------------------------------------------------------

import { FhevmType } from "@fhevm/hardhat-plugin";
import type { CipherMate } from "../../types";
import { ethers, fhevm } from "hardhat";
import type { HardhatEthersSigner } from "@nomicfoundation/hardhat-ethers/signers";

export class HardhatChainAdapter implements ChainAdapter {
  private contract: CipherMate;
  private house: HardhatEthersSigner;
  private warmupRoundId: number | null = null;
  private txHashes = new Map<number, { start?: string; end?: string; finalize?: string; abort?: string }>();

  private recordTx(roundId: number, kind: "start" | "end" | "finalize" | "abort", hash: string) {
    const rec = this.txHashes.get(roundId) ?? {};
    rec[kind] = hash;
    this.txHashes.set(roundId, rec);
  }

  constructor(contract: CipherMate, house: HardhatEthersSigner) {
    this.contract = contract;
    this.house = house;
  }

  async init(): Promise<void> {
    // Under `hardhat test` (mock, chainId 31337) the plugin is already
    // initialised — do NOT touch the CLI API there. In `hardhat run`
    // mode against a real network it needs initializeCLIApi()
    // (DEPLOY-SEPOLIA-01).
    const net = await ethers.provider.getNetwork();
    if (net.chainId === 31337n) return;
    try {
      await fhevm.initializeCLIApi();
    } catch {
      /* already initialised — fine */
    }
  }

  async houseAddress(): Promise<string> {
    return this.house.address;
  }

  async warmupDecrypt(): Promise<{ decryptMs: number; roundId: number }> {
    if (this.warmupRoundId === null) {
      // Bootstrap round: the house plays itself on reserved puzzleId 0.
      const tx = await this.contract.connect(this.house).startRound(this.house.address, 0);
      await tx.wait();
      this.warmupRoundId = Number(await this.contract.roundCount());
      this.recordTx(this.warmupRoundId, "start", tx.hash);
    }
    const t0 = Date.now();
    await this.decryptProfile(this.warmupRoundId);
    const decryptMs = Date.now() - t0;
    // Close the bootstrap round via a RECORDED abort (public trace).
    try {
      const abortTx = await this.contract.connect(this.house).abortRound(this.warmupRoundId);
      await abortTx.wait();
      this.recordTx(this.warmupRoundId, "abort", abortTx.hash);
    } catch {
      /* already terminal — warmup is idempotent */
    }
    return { decryptMs, roundId: this.warmupRoundId };
  }

  async startRound(player: string, puzzleId: number): Promise<number> {
    const tx = await this.contract.connect(this.house).startRound(player, puzzleId);
    await tx.wait();
    const roundId = Number(await this.contract.roundCount());
    this.recordTx(roundId, "start", tx.hash);
    return roundId;
  }

  async decryptProfile(roundId: number): Promise<ProfileHandles> {
    const addr = await this.contract.getAddress();
    const seed = await fhevm.userDecryptEuint(
      FhevmType.euint32,
      await this.contract.getSeed(roundId),
      addr,
      this.house,
    );
    const tierRoll = await fhevm.userDecryptEuint(
      FhevmType.euint8,
      await this.contract.getTierRoll(roundId),
      addr,
      this.house,
    );
    return { seed: Number(seed), tierRoll: Number(tierRoll) };
  }

  async endRound(roundId: number): Promise<void> {
    const tx = await this.contract.connect(this.house).endRound(roundId);
    await tx.wait();
    this.recordTx(roundId, "end", tx.hash);
  }

  async publicReveal(roundId: number): Promise<ProfileHandles> {
    const phase = Number(await this.contract.phaseOf(roundId));
    if (phase !== 3) {
      // Not yet Revealed (3): must be Ended (2) — publicDecrypt + finalize.
      const res = await fhevm.publicDecrypt([
        await this.contract.getSeed(roundId),
        await this.contract.getTierRoll(roundId),
      ]);
      const finalizeTx = await this.contract.finalizeReveal(
        roundId,
        res.clearValues[await this.contract.getSeed(roundId)],
        res.clearValues[await this.contract.getTierRoll(roundId)],
        res.decryptionProof,
      );
      await finalizeTx.wait();
      this.recordTx(roundId, "finalize", finalizeTx.hash);
    }
    // Read the clear values BACK FROM THE CONTRACT — the reveal the
    // backend reports is the one locked on-chain, not backend memory.
    const rec = await this.contract.getRound(roundId);
    return { seed: Number(rec.clearSeed), tierRoll: Number(rec.clearTierRoll) };
  }

  async getChainInfo(roundId: number): Promise<RoundChainInfo> {
    return {
      contractAddress: await this.contract.getAddress(),
      seedHandle: await this.contract.getSeed(roundId),
      tierRollHandle: await this.contract.getTierRoll(roundId),
      phase: Number(await this.contract.phaseOf(roundId)),
      seedPubliclyDecryptable: await this.contract.isSeedPubliclyDecryptable(roundId),
      txHashes: { ...(this.txHashes.get(roundId) ?? {}) },
    };
  }
}

export { ethers };
