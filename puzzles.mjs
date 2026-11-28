// CipherMate puzzle set — MIRROR of the backend's puzzles.ts (same ids,
// same FENs, same verified targets). The backend remains the source of
// truth for a round's FEN (it returns the FEN when a round starts);
// this list drives the picker UI and the mate-in-N move budget.
//
// mateIn / pv were VERIFIED with an exact forced-mate solver over
// chess.js (full search against best defence — solver output recorded
// in BUILD-03-FRONTEND.md). The frontend bug tests replay every pv and
// assert it really ends in checkmate in exactly mateIn White moves.

export const PUZZLES = [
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

export function getPuzzle(id) {
  const p = PUZZLES.find((x) => x.id === id);
  if (!p) throw new Error("unknown puzzle");
  return p;
}
