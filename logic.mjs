// CipherMate frontend — pure game logic (browser + Node tests share this).
//
// Rules enforced here (all covered by BUGTEST-03):
//   - Player moves are validated by chess.js LOCALLY first; an illegal
//     move is never sent to the backend.
//   - The backend is the source of truth for the position: after every
//     API response the local board is rebuilt from the backend's FEN,
//     so tampering with local state (console/devtools) cannot desync
//     what the backend will answer — the next sync overwrites it.
//   - Reveal is gated on the round being ENDED (contract phase flow);
//     this module refuses to treat a round as revealable before that.
//   - Anything rendered from outside data goes through escapeHtml /
//     textContent — never innerHTML with untrusted strings.

import { Chess } from "chess.js";

export function uciOf(m) {
  return m.from + m.to + (m.promotion ?? "");
}

export function createGame(fen) {
  return new Chess(fen);
}

export function gameStatus(chess) {
  if (chess.isCheckmate()) return "checkmate";
  if (chess.isStalemate()) return "stalemate";
  if (chess.isDraw()) return "draw";
  return "active";
}

/** Legal target squares for the piece on `square` (e.g. "e2"). */
export function legalTargetsFrom(chess, square) {
  try {
    return chess.moves({ square, verbose: true }).map((m) => m.to);
  } catch {
    return [];
  }
}

/**
 * Validate + apply a player move in UCI form LOCALLY.
 * Returns { ok:false } without mutating the game on an illegal move
 * (chess.js throws before mutating; the FEN is verified unchanged by
 * the bug tests), or { ok:true, san, fen, status } on success.
 */
export function tryLocalMove(chess, uci) {
  if (typeof uci !== "string" || !/^[a-h][1-8][a-h][1-8][qrbn]?$/.test(uci.trim())) {
    return { ok: false, reason: "malformed move" };
  }
  const u = uci.trim();
  const fenBefore = chess.fen();
  let played;
  try {
    played = chess.move({ from: u.slice(0, 2), to: u.slice(2, 4), promotion: u[4] });
  } catch {
    return { ok: false, reason: "illegal move" };
  }
  if (!played) return { ok: false, reason: "illegal move" };
  return { ok: true, san: played.san, fen: chess.fen(), status: gameStatus(chess), fenBefore };
}

/** Undo the last move (used to roll back a locally-applied move when the
 *  backend rejects it — the backend state wins). */
export function undo(chess) {
  chess.undo();
}

/**
 * Rebuild local state from the backend's public round state.
 * This is THE sync rule: backend FEN + history replace local state
 * wholesale. Any local tampering is discarded here.
 */
export function syncFromBackendState(state) {
  if (!state || typeof state.fen !== "string" || !Array.isArray(state.history)) {
    throw new Error("malformed backend state");
  }
  const chess = new Chess(state.fen); // throws on a malformed FEN — caller treats as fatal
  return {
    chess,
    fen: state.fen,
    history: [...state.history],
    status: state.status,
    roundId: state.roundId,
    puzzleId: state.puzzleId,
  };
}

/** A round is revealable only after it has been ended (contract phase
 *  Ended/Revealed). `ended` mirrors the backend's public state flag. */
export function canReveal(publicState) {
  return !!publicState && publicState.status === "ended";
}

/** Number of PLAYER (White) moves in a UCI history (player moves first). */
export function playerMoveCount(history) {
  return Math.ceil(history.length / 2);
}

/** Has the player used up the puzzle's mate-in-N move budget without mating? */
export function moveLimitExceeded(history, moveLimit, status) {
  return status === "active" && playerMoveCount(history) >= moveLimit && history.length % 2 === 0;
}

const HTML_ESCAPES = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
export function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => HTML_ESCAPES[c]);
}

/**
 * Puzzle selection from the URL (?puzzle=<id>). The value is treated as
 * hostile: it is parsed as a bare integer and must match a known puzzle
 * id, otherwise the default puzzle is used. The raw string is never
 * rendered anywhere.
 */
export function puzzleIdFromSearch(search, puzzles) {
  const fallback = puzzles[0].id;
  try {
    const raw = new URLSearchParams(search ?? "").get("puzzle");
    if (raw === null) return fallback;
    if (!/^\d{1,3}$/.test(raw)) return fallback;
    const id = Number(raw);
    return puzzles.some((p) => p.id === id) ? id : fallback;
  } catch {
    return fallback;
  }
}

/** Truncate a handle/address for display: 0x1234…abcd */
export function shortHex(h) {
  if (typeof h !== "string" || h.length <= 14) return String(h ?? "");
  return `${h.slice(0, 8)}…${h.slice(-6)}`;
}

export const PHASE_NAMES = ["None", "Active", "Ended", "Revealed", "Aborted"];
export function phaseName(n) {
  return PHASE_NAMES[n] ?? `Phase ${n}`;
}
