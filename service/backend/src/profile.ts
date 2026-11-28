// CipherMate bot profile derivation — SINGLE SOURCE OF TRUTH.
//
// This module is the ONLY place where a round's encrypted seed + tierRoll
// are turned into a bot profile (tier + personality) and where the PRNG
// used for move selection is defined. The backend uses it live; the
// independent verifier (verifier.ts) uses the exact same functions to
// replay a finished round. If these functions change, every previously
// played round's replay semantics change with them — treat as frozen
// once a contract with real rounds exists.
//
// Inputs come from the contract (CipherMate.sol):
//   seed     = FHE.randEuint32()  — full 32-bit encrypted random
//   tierRoll = FHE.randEuint8(4)  — uniform in [0,4) (power-of-2 bound)
//
// Derivation (deterministic, documented per FIX-01 note C4):
//   stream = splitmix32(seed)
//   r1 = stream.next()
//   tierIndex        = tierRoll in {0,1,2} ? tierRoll : r1 % 3
//                      (tierRoll == 3 happens in 25% of rounds; the tier is
//                      then drawn from the seed stream. Modulo bias of a
//                      32-bit draw mod 3 is < 2^-30 — negligible, and it is
//                      DOCUMENTED here instead of hidden.)
//   r2 = stream.next()
//   personalityIndex = r2 % 3   (same negligible, documented bias)
//
// Move-selection randomness is NOT drawn from a sequential stream: each
// bot move derives a fresh stream from (seed, FEN before the move, bot
// move number) so that move choice is a PURE function of
// (seed, move history) — the FEN is fully determined by the history.
// See moveRng() below and engine.ts.

export const TIERS = ["Rookie", "Fighter", "Assassin"] as const;
export type Tier = (typeof TIERS)[number];

export const PERSONALITIES = ["Aggressive", "Solid", "Trickster"] as const;
export type Personality = (typeof PERSONALITIES)[number];

export interface BotProfile {
  tier: Tier;
  tierIndex: number;
  personality: Personality;
  personalityIndex: number;
}

/** splitmix32: small, well-known deterministic 32-bit PRNG stream. */
export function splitmix32(seed: number) {
  let state = seed >>> 0;
  return {
    /** next unsigned 32-bit integer */
    next(): number {
      state = (state + 0x9e3779b9) >>> 0;
      let z = state;
      z = Math.imul(z ^ (z >>> 16), 0x21f0aaad);
      z = Math.imul(z ^ (z >>> 15), 0x735a2d97);
      return (z ^ (z >>> 15)) >>> 0;
    },
    /** next float in [0, 1) */
    nextFloat(): number {
      return this.next() / 4294967296;
    },
  };
}

/** FNV-1a 32-bit hash of a string (used to bind move RNG to a position). */
export function fnv1a(str: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

/**
 * Derive the bot profile from the contract's (seed, tierRoll).
 * Pure and deterministic — the verifier calls this exact function.
 */
export function deriveProfile(seed: number, tierRoll: number): BotProfile {
  if (!Number.isInteger(seed) || seed < 0 || seed > 0xffffffff) {
    throw new Error("seed out of range");
  }
  if (!Number.isInteger(tierRoll) || tierRoll < 0 || tierRoll > 3) {
    throw new Error("tierRoll out of range");
  }
  const stream = splitmix32(seed >>> 0);
  const r1 = stream.next();
  const tierIndex = tierRoll === 3 ? r1 % 3 : tierRoll;
  const r2 = stream.next();
  const personalityIndex = r2 % 3;
  return {
    tier: TIERS[tierIndex],
    tierIndex,
    personality: PERSONALITIES[personalityIndex],
    personalityIndex,
  };
}

/**
 * PRNG stream for ONE bot move. Pure function of (seed, fen, botMoveIndex):
 * replaying the same history reaches the same FEN at the same bot move
 * number, hence the same stream, hence the same move.
 */
export function moveRng(seed: number, fen: string, botMoveIndex: number) {
  const mixed = (seed ^ fnv1a(fen) ^ Math.imul(botMoveIndex + 1, 0x9e3779b9)) >>> 0;
  return splitmix32(mixed);
}
