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

/**
 * Result of ensurePlayerFree(): what had to be done to make the player's
 * previous on-chain round terminal so a new startRound will be accepted.
 * `txHash` is the abort tx (action "aborted") or the finalizeReveal tx
 * (action "revealed") — the cleanup is a public on-chain record, exactly
 * like the warmup abort.
 */
export interface PlayerCleanup {
  cleanedRoundId: number;
  action: "none" | "aborted" | "revealed";
  txHash?: string;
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
  /** Abort an Active round (recorded on-chain). Returns the tx hash. */
  abortRound(roundId: number): Promise<string>;
  /**
   * Make sure `player`'s previous on-chain round is terminal, so the
   * contract's B3 guard will accept a new startRound. Uses ONLY the
   * contract's own paths: an Active previous round is closed with a
   * recorded abortRound; an Ended one is completed through the public
   * reveal path (publicDecrypt + finalizeReveal). None/Revealed/Aborted
   * need nothing. This exists because ALL demo visitors share one
   * on-chain player (the house/demo address): one visitor stranding a
   * round mid-flight would otherwise block every later demo start.
   */
  ensurePlayerFree(player: string): Promise<PlayerCleanup>;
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
  private onEvent: (event: string, meta?: Record<string, string | number>) => void;
  /** Delay before the single warmup-abort retry. Public as a test knob. */
  abortRetryDelayMs = 2000;

  private recordTx(roundId: number, kind: "start" | "end" | "finalize" | "abort", hash: string) {
    const rec = this.txHashes.get(roundId) ?? {};
    rec[kind] = hash;
    this.txHashes.set(roundId, rec);
  }

  /** Event log — event codes + non-secret metadata only (same rule as
   *  the server logger: round ids and attempt counts, never key or
   *  profile material). */
  private logEvent(event: string, meta?: Record<string, string | number>) {
    this.onEvent(event, meta);
  }

  constructor(
    contract: CipherMate,
    house: HardhatEthersSigner,
    onEvent?: (event: string, meta?: Record<string, string | number>) => void,
  ) {
    this.contract = contract;
    this.house = house;
    this.onEvent =
      onEvent ??
      ((event, meta) => {
        const suffix = meta ? " " + Object.entries(meta).map(([k, v]) => `${k}=${v}`).join(" ") : "";
        // eslint-disable-next-line no-console
        console.log(`[ciphermate] ${event}${suffix}`);
      });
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
    // Close the bootstrap round so the house (= the demo player) is free
    // for the first real start. A stranded Active bootstrap round would
    // trip the contract's B3 guard for EVERY later demo start.
    await this.closeWarmupRound(this.warmupRoundId);
    return { decryptMs, roundId: this.warmupRoundId };
  }

  /**
   * Close the warmup bootstrap round. Already-terminal is fine (warmup
   * stays idempotent). An Active round is closed via a RECORDED abort;
   * if the abort fails it is retried ONCE after a short delay, and every
   * failure is LOGGED — the old silent catch{} here is what stranded the
   * live demo on Sepolia (bootstrap round left Active, all demo starts
   * refused). A failure that survives the retry is thrown, so the
   * caller (server start) reports the session as not warm instead of
   * pretending everything is fine. (Partially closes BUG-03-D for this
   * path: failures on the warmup-abort path are no longer silent.)
   */
  private async closeWarmupRound(roundId: number): Promise<void> {
    const phase = Number(await this.contract.phaseOf(roundId));
    if (phase === 0 || phase === 3 || phase === 4) return; // None/Revealed/Aborted — terminal
    if (phase === 2) {
      // Ended: complete it through the public reveal path.
      await this.publicReveal(roundId);
      return;
    }
    // Active: recorded abort, one retry, logged failures.
    try {
      await this.sendAbortTx(roundId);
    } catch {
      this.logEvent("warmup_abort_failed", { roundId, attempt: 1 });
      if (this.abortRetryDelayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, this.abortRetryDelayMs));
      }
      try {
        await this.sendAbortTx(roundId);
      } catch {
        this.logEvent("warmup_abort_failed", { roundId, attempt: 2 });
        throw new Error(`warmup abort failed for round ${roundId} after retry`);
      }
    }
  }

  /** The abort transaction itself, isolated so tests can inject
   *  failures by overriding this one method. */
  protected async sendAbortTx(roundId: number): Promise<string> {
    return this.abortRound(roundId);
  }

  async abortRound(roundId: number): Promise<string> {
    const tx = await this.contract.connect(this.house).abortRound(roundId);
    await tx.wait();
    this.recordTx(roundId, "abort", tx.hash);
    return tx.hash;
  }

  async ensurePlayerFree(player: string): Promise<PlayerCleanup> {
    const current = Number(await this.contract.currentRoundOf(player));
    if (current === 0) return { cleanedRoundId: 0, action: "none" };
    const phase = Number(await this.contract.phaseOf(current));
    if (phase === 1) {
      // Active — a previous visitor (or the warmup) walked away
      // mid-round. Close it with the contract's recorded abort.
      const txHash = await this.abortRound(current);
      return { cleanedRoundId: current, action: "aborted", txHash };
    }
    if (phase === 2) {
      // Ended but never revealed — complete the public reveal so the
      // round reaches its terminal Revealed phase honestly.
      await this.publicReveal(current);
      return { cleanedRoundId: current, action: "revealed", txHash: this.txHashes.get(current)?.finalize };
    }
    // None / Revealed / Aborted — already terminal.
    return { cleanedRoundId: current, action: "none" };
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
