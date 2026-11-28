// Independent replay verifier.
//
// Given ONLY the publicly revealed data of a finished round —
//   (seed, tierRoll) from the contract's public reveal,
//   the puzzle's start FEN, and the full move history (UCI, player first)
// — this replays the round and recomputes every bot move with the same
// pure functions the backend used live (profile.deriveProfile +
// engine.chooseBotMove). If any bot move differs, the backend did not
// play the profile it was dealt: verification FAILS.
//
// This module deliberately shares ONLY profile.ts/engine.ts with the
// backend (the documented single source of truth). It does not import
// the server, the chain adapter, or any backend state.

import { Chess } from "chess.js";
import { chooseBotMove, uciOf } from "./engine";
import { BotProfile, deriveProfile } from "./profile";

export interface ReplayInput {
  seed: number;
  tierRoll: number;
  startFen: string;
  /** Full move history in UCI, alternating, PLAYER (White) first. */
  moves: string[];
  claimedTier?: string;
  claimedPersonality?: string;
}

export interface ReplayResult {
  ok: boolean;
  profile: BotProfile;
  checkedBotMoves: number;
  mismatches: { ply: number; expected: string; actual: string }[];
  reason?: string;
}

export function verifyReplay(input: ReplayInput): ReplayResult {
  const profile = deriveProfile(input.seed, input.tierRoll);
  const mismatches: ReplayResult["mismatches"] = [];

  if (input.claimedTier !== undefined && input.claimedTier !== profile.tier) {
    return { ok: false, profile, checkedBotMoves: 0, mismatches, reason: "claimed tier does not match the revealed seed" };
  }
  if (input.claimedPersonality !== undefined && input.claimedPersonality !== profile.personality) {
    return {
      ok: false,
      profile,
      checkedBotMoves: 0,
      mismatches,
      reason: "claimed personality does not match the revealed seed",
    };
  }

  const chess = new Chess(input.startFen);
  let botMoveIndex = 0;
  for (let ply = 0; ply < input.moves.length; ply++) {
    const uci = input.moves[ply];
    const isBotTurn = ply % 2 === 1; // player (White) moves first
    if (isBotTurn) {
      const expected = chooseBotMove(input.seed, chess.fen(), profile, botMoveIndex);
      if (expected.uci !== uci) {
        mismatches.push({ ply, expected: expected.uci, actual: uci });
        return { ok: false, profile, checkedBotMoves: botMoveIndex + 1, mismatches, reason: "bot move does not match the revealed seed" };
      }
      botMoveIndex++;
    }
    // Apply the move; an illegal move anywhere in the history fails.
    const legal = chess.moves({ verbose: true });
    const found = legal.find((m) => uciOf(m) === uci);
    if (!found) {
      return { ok: false, profile, checkedBotMoves: botMoveIndex, mismatches, reason: `illegal move in history at ply ${ply}` };
    }
    chess.move(found);
  }
  return { ok: mismatches.length === 0, profile, checkedBotMoves: botMoveIndex, mismatches };
}
