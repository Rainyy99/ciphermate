// CipherMate bot engine — chess.js legality + tiered evaluation search.
//
// HARD INVARIANT (replay verification depends on it):
//   chooseBotMove(seed, fen, tier, personality, botMoveIndex) is a PURE
//   function. Same inputs -> same move, always. No Date, no Math.random,
//   no sequential PRNG state: the only randomness comes from
//   profile.moveRng(seed, fen, botMoveIndex).
//
// Tiers (search depth + selection):
//   Rookie   depth 1, every legal move's score is perturbed by uniform
//            noise in [-350, +350] cp from the move RNG, best noisy score
//            wins -> frequent blunders, still legal, still deterministic.
//   Fighter  depth 2, picks among the top 3 moves with a best-weighted
//            deterministic draw (index = floor(rng^2 * 3)).
//   Assassin depth 3, considers moves within 25 cp of the best (max 3),
//            then the PERSONALITY decides:
//              Aggressive — prefer a capture or a checking move.
//              Solid      — minimise the opponent's best capture gain.
//              Trickster  — maximise the opponent's number of legal replies
//                           (most complex position to play against).
import { Chess } from "chess.js";
import { moveRng } from "./profile.js";
const VALUES = { p: 100, n: 320, b: 330, r: 500, q: 900, k: 0 };
// Piece-square tables, written rank8 -> rank1 from White's perspective.
// (Simplified-evaluation style tables; Black mirrors vertically.)
const PST = {
    p: [
        0, 0, 0, 0, 0, 0, 0, 0, 50, 50, 50, 50, 50, 50, 50, 50, 10, 10, 20, 30, 30, 20, 10, 10, 5, 5, 10, 25, 25, 10, 5, 5, 0, 0, 0, 20, 20, 0,
        0, 0, 5, -5, -10, 0, 0, -5, 5, 5, 10, -10, -10, 5, 5, 5, 0, 0, 0, 0, 0, 0, 0, 0,
    ],
    n: [
        -50, -40, -30, -30, -30, -30, -40, -50, -40, -20, 0, 0, 0, 0, -20, -40, -30, 0, 10, 15, 15, 10, 0, -30, -30, 5, 15, 20, 20, 15, 5, -30, -30, 0,
        15, 20, 20, 15, 0, -30, -30, 5, 10, 15, 15, 10, 5, -30, -40, -20, 0, 5, 5, 0, -20, -40, -50, -40, -30, -30, -30, -30, -40, -50,
    ],
    b: [
        -20, -10, -10, -10, -10, -10, -10, -20, -10, 0, 0, 0, 0, 0, 0, -10, -10, 0, 5, 10, 10, 5, 0, -10, -10, 5, 5, 10, 10, 5, 5, -10, -10, 0, 10,
        10, 10, 0, -10, -10, 5, 10, 10, 10, 5, -10, -10, 0, 5, 10, 10, 0, -10, -20, -10, -10, -10, -10, -10, -10, -20,
    ],
    r: [
        0, 0, 0, 0, 0, 0, 0, 0, 5, 10, 10, 10, 10, 10, 10, 5, -5, 0, 0, 0, 0, 0, 0, -5, -5, 0, 0, 0, 0, 0, 0, -5, -5, 0, 0, 0, 0, 0, 0, -5, -5,
        0, 0, 0, 0, 0, 0, -5, -5, 0, 0, 0, 0, 0, 0, -5, 0, 0, 0, 5, 5, 0, 0, 0, 0,
    ],
    q: [
        -20, -10, -10, -5, -5, -10, -10, -20, -10, 0, 0, 0, 0, 0, 0, -10, -10, 0, 5, 5, 5, 5, 0, -10, -5, 0, 5, 5, 5, 5, 0, -5, 0, 0, 5, 5, 5, 5, 0,
        -5, -10, 5, 5, 5, 5, 0, -10, -20, -10, -10, -5, -5, -10, -10, -20,
    ],
    k: [
        -30, -40, -40, -50, -50, -40, -40, -30, -30, -40, -40, -50, -50, -40, -40, -30, -30, -40, -40, -50, -50, -40, -40, -30, -30, -40, -40, -50,
        -50, -40, -40, -30, -20, -30, -30, -40, -40, -30, -30, -20, -30, -30, -20, -30, -30, -40, -30, -30, -20, -30, -30, -40, -30, -20, -10, 20,
        20, 10, -20, -30, -20, -10, 20, 30, 20, 30, 10, 0, 0, 10, 30, 20,
    ],
};
function pstValue(piece, color, square) {
    const file = square.charCodeAt(0) - 97; // a=0
    const rank = square.charCodeAt(1) - 49; // '1'=0
    const idx = color === "w" ? (7 - rank) * 8 + file : rank * 8 + file;
    return PST[piece][idx];
}
/** Static evaluation in centipawns, White perspective. */
export function evaluate(chess) {
    if (chess.isCheckmate())
        return chess.turn() === "w" ? -100000 : 100000;
    if (chess.isStalemate() || chess.isDraw())
        return 0;
    let score = 0;
    for (const row of chess.board()) {
        for (const cell of row) {
            if (!cell)
                continue;
            const v = VALUES[cell.type] + pstValue(cell.type, cell.color, cell.square);
            score += cell.color === "w" ? v : -v;
        }
    }
    return score;
}
function negamax(chess, depth, alpha, beta) {
    const sign = chess.turn() === "w" ? 1 : -1;
    if (depth === 0)
        return sign * evaluate(chess);
    const moves = chess.moves({ verbose: true });
    if (moves.length === 0) {
        if (chess.inCheck())
            return -100000 - depth; // checkmated: worse the sooner
        return 0; // stalemate
    }
    if (chess.isDraw())
        return 0;
    let best = -Infinity;
    for (const m of moves) {
        chess.move(m);
        const val = -negamax(chess, depth - 1, -beta, -alpha);
        chess.undo();
        if (val > best)
            best = val;
        if (best > alpha)
            alpha = best;
        if (alpha >= beta)
            break;
    }
    return best;
}
export function uciOf(m) {
    return m.from + m.to + (m.promotion ?? "");
}
/** Score every legal move in `fen` with a `depth`-ply search (side to move). */
export function scoreMoves(fen, depth) {
    const chess = new Chess(fen);
    const out = [];
    for (const m of chess.moves({ verbose: true })) {
        chess.move(m);
        const score = -negamax(chess, depth - 1, -Infinity, Infinity);
        chess.undo();
        out.push({ move: m, uci: uciOf(m), score });
    }
    out.sort((a, b) => b.score - a.score || (a.uci < b.uci ? -1 : 1));
    return out;
}
const DEPTH = { Rookie: 1, Fighter: 2, Assassin: 3 };
function opponentBestCaptureGain(fenAfter) {
    const chess = new Chess(fenAfter);
    let best = 0;
    for (const m of chess.moves({ verbose: true })) {
        if (m.captured)
            best = Math.max(best, VALUES[m.captured]);
    }
    return best;
}
function opponentReplyCount(fenAfter) {
    return new Chess(fenAfter).moves().length;
}
/**
 * THE bot move choice. Pure function of (seed, fen, tier, personality,
 * botMoveIndex) — see the invariant at the top of this file.
 */
export function chooseBotMove(seed, fen, profile, botMoveIndex) {
    const { tier, personality } = profile;
    const rng = moveRng(seed, fen, botMoveIndex);
    const scored = scoreMoves(fen, DEPTH[tier]);
    if (scored.length === 0)
        throw new Error("no legal moves");
    if (tier === "Rookie") {
        // BUG-03-B fix: `best` used to stay null when every score was
        // -Infinity (a single forced reply inside a mating net: -Inf + noise
        // is still -Inf, never > the -Inf initial threshold). Seed the best
        // with the first scored move so the function always returns a move.
        let best = scored[0];
        let bestNoisy = -Infinity;
        for (const s of scored) {
            const noisy = s.score + (rng.nextFloat() * 2 - 1) * 350;
            if (noisy > bestNoisy) {
                bestNoisy = noisy;
                best = s;
            }
        }
        return best;
    }
    if (tier === "Fighter") {
        const top = scored.slice(0, Math.min(3, scored.length));
        const idx = Math.min(top.length - 1, Math.floor(Math.pow(rng.nextFloat(), 2) * top.length));
        return top[idx];
    }
    // Assassin: candidates within 25 cp of best (max 3), personality decides.
    const bestScore = scored[0].score;
    const cand = scored.filter((s) => bestScore - s.score <= 25).slice(0, 3);
    // BUG-03-A fix: when every line is a forced mate, scores are ±Infinity
    // and `bestScore - s.score` is NaN, so the filter above empties `cand`
    // and the personality branches returned undefined. Fall back to the
    // engine's top-scored move (deterministic — verifier sees the same one).
    if (cand.length === 0)
        return scored[0];
    if (cand.length === 1)
        return cand[0];
    const after = (s) => {
        const c = new Chess(fen);
        c.move(s.move);
        return c.fen();
    };
    if (personality === "Aggressive") {
        const hot = cand.find((s) => s.move.captured || s.move.san.includes("+") || s.move.san.includes("#"));
        return hot ?? cand[0];
    }
    if (personality === "Solid") {
        return [...cand].sort((a, b) => opponentBestCaptureGain(after(a)) - opponentBestCaptureGain(after(b)) || b.score - a.score)[0];
    }
    // Trickster
    return [...cand].sort((a, b) => opponentReplyCount(after(b)) - opponentReplyCount(after(a)) || b.score - a.score)[0];
}
