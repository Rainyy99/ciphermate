// CipherMate frontend — browser wiring.
//
// Trust rules (BUGTEST-03):
//   - This bundle holds NO secrets: no house key, no admin token, no
//     decryption material. Rounds are started through the backend's
//     DEMO routes (server-side fixed demo player), so the admin token
//     never ships to a browser.
//   - The board is rendered with textContent only; outside strings are
//     never injected as HTML.
//   - The backend is the source of truth: after every API response the
//     local position is rebuilt from the backend's FEN (logic.mjs).

import {
  canReveal,
  createGame,
  gameStatus,
  legalTargetsFrom,
  moveLimitExceeded,
  phaseName,
  playerMoveCount,
  puzzleIdFromSearch,
  shortHex,
  syncFromBackendState,
  tryLocalMove,
  uciOf,
  undo,
} from "./logic.mjs";
import { PUZZLES, getPuzzle } from "./puzzles.mjs";
import { verifyReplay } from "./vendor/verifier.js";

const cfg = window.CIPHERMATE_CONFIG ?? {};
const BACKEND = (cfg.backendUrl ?? "http://127.0.0.1:8787").replace(/\/$/, "");
const EXPLORER = cfg.explorerBase ?? "https://sepolia.etherscan.io";
const LS_KEY = "ciphermate.roundId";

const GLYPHS = { k: "♚", q: "♛", r: "♜", b: "♝", n: "♞", p: "♟" };

const el = (id) => document.getElementById(id);
const boardEl = el("board");
const statusEl = el("status");
const logEl = el("log");
const revealEl = el("reveal");

let chess = createGame(PUZZLES[0].fen);
let selected = null;
let round = null; // { roundId, puzzleId, history, status, ended }
let busy = false;

function setStatus(msg) {
  statusEl.textContent = msg;
}

function logLine(text) {
  const li = document.createElement("li");
  li.textContent = text;
  logEl.prepend(li);
}

function squareName(i) {
  return "abcdefgh"[i % 8] + String(8 - Math.floor(i / 8));
}

function renderBoard() {
  boardEl.replaceChildren();
  const pos = new Map();
  for (const row of chess.board()) for (const cell of row) if (cell) pos.set(cell.square, cell);
  const targets = selected ? legalTargetsFrom(chess, selected) : [];
  for (let i = 0; i < 64; i++) {
    const sq = squareName(i);
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "sq " + ((Math.floor(i / 8) + (i % 8)) % 2 === 0 ? "light" : "dark");
    if (sq === selected) btn.classList.add("sel");
    if (targets.includes(sq)) btn.classList.add("target");
    const piece = pos.get(sq);
    if (piece) {
      btn.textContent = GLYPHS[piece.type];
      btn.classList.add(piece.color === "w" ? "pw" : "pb");
    }
    btn.dataset.square = sq;
    btn.addEventListener("click", () => onSquare(sq));
    boardEl.appendChild(btn);
  }
}

async function api(method, path, json) {
  const res = await fetch(BACKEND + path, {
    method,
    headers: { "content-type": "application/json" },
    body: json !== undefined ? JSON.stringify(json) : undefined,
  });
  const text = await res.text();
  let body = null;
  try {
    body = JSON.parse(text);
  } catch {
    /* non-JSON */
  }
  return { status: res.status, body };
}

async function refreshExplorer() {
  if (!round) return;
  const r = await api("GET", `/rounds/${round.roundId}/chain`);
  if (r.status !== 200 || !r.body) return;
  const info = r.body;
  el("xp-contract").textContent = info.contractAddress;
  el("xp-contract").href = `${EXPLORER}/address/${info.contractAddress}`;
  el("xp-round").textContent = String(round.roundId);
  el("xp-phase").textContent = phaseName(info.phase);
  el("xp-seed").textContent = shortHex(info.seedHandle);
  el("xp-tier").textContent = shortHex(info.tierRollHandle);
  el("xp-pub").textContent = info.seedPubliclyDecryptable ? "yes — reveal unlocked" : "no — still sealed";
  const txBox = el("xp-txs");
  txBox.replaceChildren();
  for (const [kind, hash] of Object.entries(info.txHashes ?? {})) {
    const a = document.createElement("a");
    a.href = `${EXPLORER}/tx/${hash}`;
    a.textContent = `${kind}: ${shortHex(hash)}`;
    a.target = "_blank";
    a.rel = "noopener";
    txBox.appendChild(a);
  }
}

function adoptBackendState(state) {
  const synced = syncFromBackendState(state);
  chess = synced.chess;
  round.history = synced.history;
  round.status = state.status;
  selected = null;
  renderBoard();
  const p = getPuzzle(round.puzzleId);
  el("moves-left").textContent =
    p.moveLimit != null ? `${Math.max(0, p.moveLimit - playerMoveCount(round.history))} of ${p.moveLimit} moves left to mate` : "";
}

async function startRound() {
  if (busy) return;
  busy = true;
  setStatus("Starting round — the bot's profile is being rolled encrypted on-chain…");
  try {
    const puzzleId = Number(el("puzzle").value);
    const r = await api("POST", "/demo/rounds", { puzzleId });
    if (r.status !== 201) {
      setStatus(`Could not start a round (${r.body?.error ?? r.status}). If a previous round is still open, finish it — or it expires on its own after 10 minutes without a move.`);
      return;
    }
    round = { roundId: r.body.roundId, puzzleId: r.body.puzzleId, history: [], status: "active", ended: false };
    localStorage.setItem(LS_KEY, String(round.roundId));
    revealEl.replaceChildren();
    el("btn-reveal").disabled = true;
    adoptBackendState({ ...r.body, history: [], roundId: r.body.roundId, puzzleId: r.body.puzzleId });
    logLine(`Round #${round.roundId} started on ${getPuzzle(round.puzzleId).name}. Bot profile: sealed.`);
    setStatus("Your move. The bot's tier and seed are encrypted on-chain — you are playing a brain you cannot read.");
    await refreshExplorer();
  } finally {
    busy = false;
  }
}

async function restoreRound() {
  const saved = localStorage.getItem(LS_KEY);
  if (!saved) return;
  const r = await api("GET", `/rounds/${saved}`);
  if (r.status !== 200) {
    // Honest loss: backend round state is in-memory; if the backend was
    // restarted the round is gone, and we say so instead of faking it.
    localStorage.removeItem(LS_KEY);
    setStatus("Your previous round no longer exists on the backend (its state is in-memory) — start a new round.");
    return;
  }
  round = {
    roundId: r.body.roundId,
    puzzleId: r.body.puzzleId,
    history: r.body.history,
    status: r.body.status,
    ended: r.body.status === "ended",
  };
  el("puzzle").value = String(round.puzzleId);
  adoptBackendState(r.body);
  el("btn-reveal").disabled = !canReveal({ status: round.status });
  logLine(`Round #${round.roundId} restored from the backend.`);
  setStatus(round.ended ? "This round was already ended — you can reveal its profile." : "Round restored. Your move.");
  await refreshExplorer();
}

async function onSquare(sq) {
  if (!round || round.ended || busy) return;
  if (round.status !== "active" && round.status !== undefined && round.history.length && gameStatus(chess) !== "active") return;
  if (!selected) {
    const piece = chess.get(sq);
    if (piece && piece.color === "w") {
      selected = sq;
      renderBoard();
    }
    return;
  }
  if (selected === sq) {
    selected = null;
    renderBoard();
    return;
  }
  const from = selected;
  selected = null;
  // Default promotion: queen (puzzle endgames promote to queen in practice).
  let uci = from + sq;
  const piece = chess.get(from);
  if (piece && piece.type === "p" && (sq[1] === "8" || sq[1] === "1")) uci += "q";
  const local = tryLocalMove(chess, uci);
  if (!local.ok) {
    renderBoard();
    setStatus(`Illegal move — ${uci} is not legal here. Nothing was sent to the backend.`);
    return;
  }
  renderBoard();
  busy = true;
  setStatus("Move sent — the mystery bot is thinking…");
  try {
    const r = await api("POST", `/rounds/${round.roundId}/move`, { move: uci });
    if (r.status !== 200) {
      undo(chess); // backend rejected it: backend state wins, roll back
      renderBoard();
      setStatus(`The backend rejected that move (${r.body?.error ?? r.status}); the position was restored.`);
      return;
    }
    logLine(`You: ${uci}${r.body.botMove ? ` — Bot: ${r.body.botMove}` : ""}`);
    const state = await api("GET", `/rounds/${round.roundId}`);
    if (state.status === 200) adoptBackendState(state.body);
    await afterMove(r.body.status);
  } finally {
    busy = false;
  }
}

async function afterMove(lastStatus) {
  const p = getPuzzle(round.puzzleId);
  const status = gameStatus(chess);
  if (status === "checkmate") {
    // If the last move in history is the player's, the bot was mated.
    const playerMovedLast = round.history.length % 2 === 1;
    setStatus(playerMovedLast ? "CHECKMATE — you mated the mystery bot! Close the round to reveal who it was." : "Checkmate — the bot mated you. Close the round to reveal who it was.");
    el("btn-reveal").disabled = false;
    round.finished = true;
    return;
  }
  if (status === "stalemate" || status === "draw") {
    setStatus("The game is drawn. Close the round to reveal the bot's profile.");
    el("btn-reveal").disabled = false;
    round.finished = true;
    return;
  }
  if (p.moveLimit != null && moveLimitExceeded(round.history, p.moveLimit, "active")) {
    setStatus(`Move budget spent — no mate in ${p.moveLimit}. The bot survives this time. Close the round to reveal it.`);
    el("btn-reveal").disabled = false;
    round.finished = true;
    return;
  }
  setStatus("Your move.");
  await refreshExplorer();
}

async function closeAndReveal() {
  if (!round || busy) return;
  busy = true;
  try {
    if (!round.ended) {
      const end = await api("POST", `/demo/rounds/${round.roundId}/end`);
      if (end.status !== 200) {
        setStatus(`Could not close the round (${end.body?.error ?? end.status}).`);
        return;
      }
      round.ended = true;
      round.status = "ended";
      logLine(`Round #${round.roundId} closed on-chain — reveal requested.`);
    }
    setStatus("Revealing — public decryption via the Zama relayer, then replay verification in your browser…");
    const r = await api("GET", `/rounds/${round.roundId}/reveal`);
    if (r.status !== 200) {
      setStatus(`Reveal failed (${r.body?.error ?? r.status}).`);
      return;
    }
    const { profile, replay } = r.body;
    let verdict;
    try {
      const v = verifyReplay({ ...replay, claimedTier: profile.tier, claimedPersonality: profile.personality });
      verdict = v.ok ? `ACCEPTED — ${v.checkedBotMoves} bot move(s) replay exactly from the revealed seed` : `REJECTED — ${v.reason ?? "mismatch"}`;
    } catch (e) {
      verdict = `REJECTED — verifier error: ${e.message}`;
    }
    revealEl.replaceChildren();
    const h = document.createElement("h3");
    h.textContent = `It was: ${profile.tier} · ${profile.personality}`;
    const p1 = document.createElement("p");
    p1.textContent = `Revealed seed ${replay.seed} · tier roll ${replay.tierRoll} (read back from the contract, not from the backend's memory).`;
    const p2 = document.createElement("p");
    p2.textContent = `Replay verification: ${verdict}.`;
    p2.className = verdict.startsWith("ACCEPTED") ? "ok" : "bad";
    revealEl.append(h, p1, p2);
    logLine(`Reveal: ${profile.tier} / ${profile.personality} — verification ${verdict.split(" — ")[0]}.`);
    setStatus("Round revealed and verified. Start a new round whenever you like.");
    localStorage.removeItem(LS_KEY);
    await refreshExplorer();
  } finally {
    busy = false;
  }
}

function init() {
  const sel = el("puzzle");
  for (const p of PUZZLES) {
    const opt = document.createElement("option");
    opt.value = String(p.id);
    opt.textContent = p.mateIn != null ? `${p.name} — mate in ${p.mateIn}` : p.name;
    sel.appendChild(opt);
  }
  sel.value = String(puzzleIdFromSearch(window.location.search, PUZZLES));
  const showGoal = () => {
    const p = getPuzzle(Number(sel.value));
    el("goal").textContent = p.goal;
    if (!round) {
      chess = createGame(p.fen);
      renderBoard();
    }
  };
  sel.addEventListener("change", showGoal);
  showGoal();
  el("btn-start").addEventListener("click", startRound);
  el("btn-reveal").addEventListener("click", closeAndReveal);
  el("btn-reveal").disabled = true;
  restoreRound();
}

init();
