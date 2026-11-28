// CipherMate puzzle set (player is always White, bot is always Black).
//
// Fase 3 curation: three endgame positions with EXACT forced-mate
// targets, verified with a chess.js forced-mate solver (full search
// against best defence — see BUILD-03-FRONTEND.md for solver output).
// The target is the mate length against PERFECT defence; weaker bot
// tiers may allow a faster mate, never a slower forced one.
// `pv` is one principal variation (best-defence line) as proof.

export interface Puzzle {
  id: number;
  name: string;
  fen: string;
  goal: string;
  /** Verified forced mate, in White moves, against best defence. */
  mateIn: number;
  /** Player move budget for the round = mateIn. */
  moveLimit: number;
  /** Principal variation (UCI, White first) ending in checkmate. */
  pv: string[];
}

export const PUZZLES: Puzzle[] = [
  {
    id: 1,
    name: "The Net",
    fen: "k7/8/1K6/8/8/8/8/1Q6 w - - 0 1",
    goal: "White to move: the black king is cornered and your king holds the net — spring the queen. Mate in 2.",
    mateIn: 2,
    moveLimit: 2,
    pv: ["b1a2", "a8b8", "a2g8"],
  },
  {
    id: 2,
    name: "Rook Guillotine",
    fen: "6k1/8/6K1/8/8/8/8/7R w - - 0 1",
    goal: "White to move: cut the king off on the back rank and drop the rook. Mate in 2.",
    mateIn: 2,
    moveLimit: 2,
    pv: ["g6f6", "g8f8", "h1h8"],
  },
  {
    id: 3,
    name: "The Long Hunt",
    fen: "8/8/8/8/8/8/7k/Q3K3 w - - 0 1",
    goal: "White to move: walk your king up, cut the corner king off, and bring the queen across the board. Mate in 3.",
    mateIn: 3,
    moveLimit: 3,
    pv: ["e1f2", "h2h3", "a1a4", "h3h2", "a4h4"],
  },
];

export function getPuzzle(puzzleId: number): Puzzle {
  const p = PUZZLES.find((x) => x.id === puzzleId);
  if (!p) throw new Error("unknown puzzle");
  return p;
}
