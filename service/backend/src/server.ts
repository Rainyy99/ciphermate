// CipherMate bot backend — HTTP layer.
//
// Trust & secrecy rules for this layer (all covered by BUGTEST-02):
//   - The round's seed / tier / personality live ONLY in this process's
//     memory. No endpoint returns them before the round is revealed, no
//     error response contains them, and the logger is never given them.
//   - Endpoints that make the house sign a transaction (POST /rounds,
//     POST /rounds/:id/end) require the admin token (x-admin-token).
//     The move endpoint signs nothing — the game itself is off-chain;
//     only the profile lifecycle is on-chain.
//   - The reveal endpoint reports values read back FROM THE CONTRACT
//     (adapter.publicReveal), never from backend memory. Backend memory
//     is only used as a consistency cross-check; a mismatch is a 500.

import { Chess } from "chess.js";
import * as http from "http";
import { timingSafeEqual } from "crypto";
import type { ChainAdapter, ProfileHandles } from "./chain";
import { chooseBotMove, uciOf } from "./engine";
import { BotProfile, deriveProfile } from "./profile";
import { getPuzzle } from "./puzzles";
import { ethers } from "ethers";

// ---------------------------------------------------------------------------
// Logger — event codes + non-secret metadata only.
// ---------------------------------------------------------------------------

export interface Logger {
  entries: string[];
  log(event: string, meta?: Record<string, string | number>): void;
}

export function createLogger(): Logger {
  const entries: string[] = [];
  return {
    entries,
    log(event, meta) {
      const suffix = meta ? " " + Object.entries(meta).map(([k, v]) => `${k}=${v}`).join(" ") : "";
      const line = `${event}${suffix}`;
      entries.push(line);
      // eslint-disable-next-line no-console
      console.log(`[ciphermate] ${line}`);
    },
  };
}

// ---------------------------------------------------------------------------
// Round state (in-memory; seed/profile NEVER leave this structure)
// ---------------------------------------------------------------------------

interface RoundState {
  roundId: number;
  player: string;
  puzzleId: number;
  startFen: string;
  chess: Chess;
  history: string[]; // UCI, player first
  botMoves: string[];
  seed: number;
  tierRoll: number;
  profile: BotProfile;
  ended: boolean;
  gameStatus: string; // active | checkmate | stalemate | draw
  demo?: boolean;
  /** Last activity on this round (start, or a played move). Drives the
   *  demo idle-expiry: a round nobody plays is aborted on-chain. */
  lastActivityAt: number;
}

export interface BackendOptions {
  adapter: ChainAdapter;
  adminToken: string;
  logger?: Logger;
  /** max POST /rounds per minute per IP (basic abuse brake) */
  startRateLimitPerMin?: number;
  /**
   * Demo mode (Fase 3 frontend): when true, POST /demo/rounds and
   * POST /demo/rounds/:id/end work WITHOUT the admin token, so the
   * token never has to ship in a browser bundle. Demo rounds are always
   * started for `demoPlayer` and are rate-limited much harder. This is a
   * DEMO affordance, not production auth — see U1/U2 in BUGTEST-02/03.
   */
  demoMode?: boolean;
  demoPlayer?: string;
  demoRateLimitPerMin?: number;
  /**
   * Idle expiry for demo rounds (ms). A demo round with no move for this
   * long is aborted on-chain by the house (the contract's recorded abort),
   * freeing the shared demo player. The same window protects a live
   * round: a new demo start is refused (409) while the current round is
   * active AND has seen activity within the window. Default 10 minutes.
   */
  demoIdleMs?: number;
  /**
   * CORS allow-list (hosted deployment): when set, the
   * Access-Control-Allow-Origin response header echoes the request's
   * Origin only if it is in this list (otherwise the first entry is
   * sent, which browsers will not accept for unlisted origins). When
   * unset, the historical behaviour is kept: allow any origin ("*") —
   * the local demo setup. Wired from the FRONTEND_ORIGIN env var in
   * main.ts; admin endpoints still require the token either way.
   */
  corsOrigins?: string[];
}

export class BotBackend {
  private adapter: ChainAdapter;
  private adminToken: string;
  private logger: Logger;
  private rounds = new Map<number, RoundState>();
  private server: http.Server | null = null;
  private startHits = new Map<string, number[]>();
  private demoHits = new Map<string, number[]>();
  private rateLimit: number;
  private demoMode: boolean;
  private demoPlayer: string | null;
  private demoRateLimit: number;
  private demoIdleMs: number;
  private sweepTimer: ReturnType<typeof setInterval> | null = null;
  private corsOrigins: string[] | null;
  private originByRes = new WeakMap<http.ServerResponse, string>();

  sessionWarm = false;
  warmupMs: number | null = null;
  lastDecryptMs: number | null = null;

  constructor(opts: BackendOptions) {
    this.adapter = opts.adapter;
    this.adminToken = opts.adminToken;
    this.logger = opts.logger ?? createLogger();
    this.rateLimit = opts.startRateLimitPerMin ?? 30;
    this.demoMode = opts.demoMode ?? false;
    this.demoPlayer = opts.demoPlayer ?? null;
    this.demoRateLimit = opts.demoRateLimitPerMin ?? 5;
    this.demoIdleMs = opts.demoIdleMs ?? 10 * 60_000;
    this.corsOrigins = opts.corsOrigins && opts.corsOrigins.length > 0 ? [...opts.corsOrigins] : null;
  }

  get log(): Logger {
    return this.logger;
  }

  /** Initialise the chain API and warm the decryption session. */
  async start(port = 0): Promise<number> {
    await this.adapter.init();
    try {
      const w = await this.adapter.warmupDecrypt();
      this.sessionWarm = true;
      this.warmupMs = w.decryptMs;
      this.logger.log("session_warm", { ms: w.decryptMs });
    } catch {
      this.sessionWarm = false;
      this.logger.log("session_warm_failed");
    }
    this.server = http.createServer((req, res) => {
      this.handle(req, res).catch(() => {
        this.send(res, 500, { error: "internal error" });
      });
    });
    await new Promise<void>((resolve) => this.server!.listen(port, resolve));
    const actual = (this.server.address() as { port: number }).port;
    this.logger.log("server_started", { port: actual });
    if (this.demoMode && this.demoPlayer) {
      // Boot cleanup: a demo round orphaned by a previous process (e.g. a
      // restart mid-round) has no in-memory session and can never be
      // played — close it through the recorded paths now instead of
      // leaving the shared demo player locked until a visitor trips
      // over it.
      try {
        const clean = await this.adapter.ensurePlayerFree(this.demoPlayer);
        if (clean.action !== "none") {
          this.logger.log("boot_preclean", { roundId: clean.cleanedRoundId, action: clean.action });
        }
      } catch {
        this.logger.log("boot_preclean_failed");
      }
      // Idle sweeper: expire demo rounds nobody is playing.
      this.sweepTimer = setInterval(() => {
        void this.sweepIdleDemoRounds();
      }, 60_000);
      this.sweepTimer.unref?.();
    }
    return actual;
  }

  async stop(): Promise<void> {
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = null;
    }
    if (this.server) await new Promise<void>((resolve) => this.server!.close(() => resolve()));
    this.server = null;
  }

  // -------------------------------------------------------------------------
  // HTTP plumbing
  // -------------------------------------------------------------------------

  private send(res: http.ServerResponse, status: number, body: unknown) {
    const raw = JSON.stringify(body);
    // The demo frontend is a static site on another origin (Vercel /
    // local static server). CORS here exposes only what the endpoints
    // already return publicly; admin endpoints still require the token
    // header. With an allow-list configured (FRONTEND_ORIGIN), echo
    // only listed origins; without one, keep the historical "*".
    const allowOrigin = this.originByRes.get(res) ?? "*";
    const headers: Record<string, string> = {
      "content-type": "application/json",
      "access-control-allow-origin": allowOrigin,
      "access-control-allow-headers": "content-type, x-admin-token",
      "access-control-allow-methods": "GET, POST, OPTIONS",
    };
    if (allowOrigin !== "*") headers["vary"] = "Origin";
    res.writeHead(status, headers);
    res.end(raw);
  }

  private async body(req: http.IncomingMessage): Promise<any> {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    if (chunks.length === 0) return {};
    try {
      return JSON.parse(Buffer.concat(chunks).toString("utf8"));
    } catch {
      throw new Error("bad json");
    }
  }

  private isAdmin(req: http.IncomingMessage): boolean {
    const t = req.headers["x-admin-token"];
    if (typeof t !== "string") return false;
    const a = Buffer.from(t);
    const b = Buffer.from(this.adminToken);
    return a.length === b.length && timingSafeEqual(a, b);
  }

  private rateLimited(ip: string): boolean {
    const now = Date.now();
    const hits = (this.startHits.get(ip) ?? []).filter((t) => now - t < 60000);
    hits.push(now);
    this.startHits.set(ip, hits);
    return hits.length > this.rateLimit;
  }

  private demoRateLimited(ip: string): boolean {
    const now = Date.now();
    const hits = (this.demoHits.get(ip) ?? []).filter((t) => now - t < 60000);
    hits.push(now);
    this.demoHits.set(ip, hits);
    return hits.length > this.demoRateLimit;
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse) {
    if (this.corsOrigins) {
      const o = req.headers.origin;
      this.originByRes.set(res, o && this.corsOrigins.includes(o) ? o : this.corsOrigins[0]);
    }
    const url = new URL(req.url ?? "/", "http://localhost");
    const parts = url.pathname.split("/").filter(Boolean);
    try {
      if (req.method === "OPTIONS") return this.send(res, 204, {});
      if (req.method === "GET" && url.pathname === "/health") {
        return this.send(res, 200, {
          status: "ok",
          sessionWarm: this.sessionWarm,
          warmupMs: this.warmupMs,
          lastDecryptMs: this.lastDecryptMs,
          demoMode: this.demoMode,
        });
      }
      if (req.method === "POST" && url.pathname === "/rounds") return await this.startRound(req, res);
      // Demo routes (no admin token — see BackendOptions.demoMode):
      if (req.method === "POST" && url.pathname === "/demo/rounds") return await this.demoStartRound(req, res);
      if (req.method === "POST" && parts[0] === "demo" && parts[1] === "rounds" && parts[3] === "end") {
        const st = this.rounds.get(Number(parts[2]));
        if (!st) return this.send(res, 404, { error: "round not found" });
        return await this.demoEnd(req, res, st);
      }
      if (parts[0] === "rounds" && parts.length >= 2) {
        const roundId = Number(parts[1]);
        const st = this.rounds.get(roundId);
        if (req.method === "GET" && parts.length === 2) {
          if (!st) return this.send(res, 404, { error: "round not found" });
          return this.send(res, 200, this.publicState(st));
        }
        if (req.method === "GET" && parts[2] === "chain") {
          if (!st) return this.send(res, 404, { error: "round not found" });
          const info = await this.adapter.getChainInfo(roundId);
          return this.send(res, 200, info);
        }
        if (req.method === "POST" && parts[2] === "move") {
          if (!st) return this.send(res, 404, { error: "round not found" });
          return await this.move(req, res, st);
        }
        if (req.method === "POST" && parts[2] === "end") {
          if (!st) return this.send(res, 404, { error: "round not found" });
          return await this.end(req, res, st);
        }
        if (req.method === "GET" && parts[2] === "reveal") {
          if (!st) return this.send(res, 404, { error: "round not found" });
          return await this.reveal(req, res, st);
        }
      }
      return this.send(res, 404, { error: "not found" });
    } catch {
      // Generic error only: no internals, no state, no profile material.
      return this.send(res, 500, { error: "internal error" });
    }
  }

  private publicState(st: RoundState) {
    return {
      roundId: st.roundId,
      player: st.player,
      puzzleId: st.puzzleId,
      fen: st.chess.fen(),
      history: [...st.history],
      status: st.ended ? "ended" : st.gameStatus,
    };
  }

  // -------------------------------------------------------------------------
  // Endpoints
  // -------------------------------------------------------------------------

  private async startRound(req: http.IncomingMessage, res: http.ServerResponse) {
    if (!this.isAdmin(req)) return this.send(res, 401, { error: "unauthorized" });
    const ip = req.socket.remoteAddress ?? "unknown";
    if (this.rateLimited(ip)) return this.send(res, 429, { error: "rate limited" });
    const b = await this.body(req);
    const player = b?.player;
    const puzzleId = Number(b?.puzzleId);
    if (typeof player !== "string" || !ethers.isAddress(player)) {
      return this.send(res, 400, { error: "invalid player" });
    }
    const out = await this.createRound(player, puzzleId, false);
    return this.send(res, out.status, out.body);
  }

  /** Demo start: NO admin token (the token must never ship to a browser).
   *  The player is fixed server-side; only the puzzle choice is the
   *  client's. Disabled unless demoMode was configured at startup. */
  private async demoStartRound(req: http.IncomingMessage, res: http.ServerResponse) {
    if (!this.demoMode || !this.demoPlayer) return this.send(res, 404, { error: "not found" });
    const ip = req.socket.remoteAddress ?? "unknown";
    if (this.demoRateLimited(ip)) return this.send(res, 429, { error: "rate limited" });
    const b = await this.body(req);
    const puzzleId = Number(b?.puzzleId);
    // LIVE-ROUND PROTECTION: if a demo round is held by this process and
    // is genuinely being PLAYED — at least one move on the board and
    // activity within the idle window — a new start must NOT abort it
    // out from under the player: refuse with 409 and let that game
    // finish or expire. A round with NO moves yet is not being played;
    // it stays on the old self-heal path (preclean below cleans it up),
    // so a stranded start can never block the next visitor.
    const live = this.liveDemoRound();
    if (live && live.history.length > 0 && Date.now() - live.lastActivityAt < this.demoIdleMs) {
      return this.send(res, 409, { error: "a round is already in progress" });
    }
    // SELF-HEAL: every demo visitor shares ONE on-chain player (the demo
    // player), and the contract's B3 guard refuses a new start while
    // that player's previous round is non-terminal. A visitor who closed
    // the tab mid-round (Active) or after ending without revealing
    // (Ended) would otherwise strand EVERY later visitor. Clean the
    // previous round up first, through the contract's own recorded
    // paths (abort / public reveal) — never by weakening the guard.
    try {
      const clean = await this.adapter.ensurePlayerFree(this.demoPlayer);
      if (clean.action !== "none") {
        this.logger.log("demo_preclean", { roundId: clean.cleanedRoundId, action: clean.action });
        const stale = this.rounds.get(clean.cleanedRoundId);
        if (stale && !stale.ended) stale.ended = true;
      }
    } catch {
      this.logger.log("demo_preclean_failed", { player: this.demoPlayer });
      // Fall through: createRound surfaces the contract's refusal as a
      // generic 409 if the player is genuinely still blocked.
    }
    const out = await this.createRound(this.demoPlayer, puzzleId, true);
    return this.send(res, out.status, out.body);
  }

  /** Demo end: only rounds that were started through the demo route can
   *  be ended through it. Same on-chain effect as the admin end. */
  private async demoEnd(req: http.IncomingMessage, res: http.ServerResponse, st: RoundState) {
    if (!this.demoMode) return this.send(res, 404, { error: "not found" });
    if (!st.demo) return this.send(res, 403, { error: "not a demo round" });
    return await this.end(req, res, st, true);
  }

  /** The demo round currently being played through this process, if any. */
  private liveDemoRound(): RoundState | null {
    if (!this.demoPlayer) return null;
    for (const st of this.rounds.values()) {
      if (st.demo && st.player === this.demoPlayer && !st.ended && st.gameStatus === "active") return st;
    }
    return null;
  }

  /**
   * Idle expiry: abort demo rounds that have seen no move for demoIdleMs,
   * through the contract's recorded abort. Runs on a timer in demo mode;
   * a round that is being played is never touched (activity resets the
   * clock on every move).
   */
  private async sweepIdleDemoRounds(): Promise<void> {
    const now = Date.now();
    for (const st of this.rounds.values()) {
      if (!st.demo || st.ended || st.gameStatus !== "active") continue;
      if (now - st.lastActivityAt < this.demoIdleMs) continue;
      try {
        await this.adapter.abortRound(st.roundId);
        st.ended = true;
        this.logger.log("demo_idle_expired", { roundId: st.roundId, idleMs: now - st.lastActivityAt });
      } catch {
        this.logger.log("demo_idle_expire_failed", { roundId: st.roundId });
      }
    }
  }

  /**
   * decryptProfile with bounded retries: the FHE userDecrypt path can
   * fail transiently (cold session, relayer hiccup — both measured on
   * Sepolia), and a single failure must not kill a round start.
   */
  private async decryptProfileWithRetry(roundId: number): Promise<ProfileHandles> {
    const delays = [3_000, 8_000];
    let lastErr: unknown;
    for (let attempt = 0; attempt <= delays.length; attempt++) {
      const t0 = Date.now();
      try {
        const prof = await this.adapter.decryptProfile(roundId);
        this.lastDecryptMs = Date.now() - t0;
        return prof;
      } catch (e) {
        lastErr = e;
        this.logger.log("decrypt_attempt_failed", { roundId, attempt: attempt + 1 });
        if (attempt < delays.length) await new Promise((r) => setTimeout(r, delays[attempt]));
      }
    }
    throw lastErr;
  }

  private async createRound(
    player: string,
    puzzleId: number,
    demo: boolean,
  ): Promise<{ status: number; body: unknown }> {
    let puzzle;
    try {
      puzzle = getPuzzle(puzzleId);
    } catch {
      return { status: 400, body: { error: "invalid puzzle" } };
    }
    let roundId: number;
    try {
      roundId = await this.adapter.startRound(player, puzzleId);
    } catch {
      // e.g. the contract refuses a second Active round for this player.
      this.logger.log("round_start_refused", { player });
      return { status: 409, body: { error: "round could not be started" } };
    }
    let prof: ProfileHandles;
    try {
      prof = await this.decryptProfileWithRetry(roundId);
    } catch {
      // The round exists on-chain but its profile could not be decrypted.
      // Do NOT leave it Active as an orphan — it would lock this player
      // and the visitor would just see a dead start. Close it through
      // the contract's recorded abort, then answer a clean 503.
      this.logger.log("round_decrypt_failed", { roundId });
      try {
        await this.adapter.abortRound(roundId);
        this.logger.log("round_orphan_cleaned", { roundId });
      } catch {
        this.logger.log("round_orphan_cleanup_failed", { roundId });
      }
      return { status: 503, body: { error: "round could not be started" } };
    }
    const profile = deriveProfile(prof.seed, prof.tierRoll);
    const st: RoundState = {
      roundId,
      player,
      puzzleId,
      startFen: puzzle.fen,
      chess: new Chess(puzzle.fen),
      history: [],
      botMoves: [],
      seed: prof.seed,
      tierRoll: prof.tierRoll,
      profile,
      ended: false,
      gameStatus: "active",
      demo,
      lastActivityAt: Date.now(),
    };
    this.rounds.set(roundId, st);
    this.logger.log("round_started", { roundId, player, puzzleId });
    return { status: 201, body: { roundId, puzzleId, fen: st.chess.fen(), status: "active" } };
  }

  private async move(req: http.IncomingMessage, res: http.ServerResponse, st: RoundState) {
    if (st.ended) return this.send(res, 409, { error: "round already ended" });
    if (st.gameStatus !== "active") return this.send(res, 409, { error: "game already finished" });
    const b = await this.body(req);
    const raw = typeof b?.move === "string" ? b.move.trim() : "";
    // Parse UCI (e2e4 / e7e8q) or SAN (Nf3, exd5).
    let played;
    try {
      if (/^[a-h][1-8][a-h][1-8][qrbn]?$/.test(raw)) {
        played = st.chess.move({ from: raw.slice(0, 2), to: raw.slice(2, 4), promotion: raw[4] });
      } else {
        played = st.chess.move(raw);
      }
    } catch {
      return this.send(res, 400, { error: "illegal move" });
    }
    if (!played) return this.send(res, 400, { error: "illegal move" });
    st.history.push(uciOf(played));
    this.updateGameStatus(st);
    let botMove: string | null = null;
    if (st.gameStatus === "active") {
      const bot = chooseBotMove(st.seed, st.chess.fen(), st.profile, st.botMoves.length);
      const applied = st.chess.move(bot.move);
      botMove = uciOf(applied);
      st.history.push(botMove);
      st.botMoves.push(botMove);
      this.updateGameStatus(st);
    }
    st.lastActivityAt = Date.now();
    this.logger.log("move_played", { roundId: st.roundId, ply: st.history.length });
    return this.send(res, 200, {
      roundId: st.roundId,
      playerMove: st.history[st.history.length - (botMove ? 2 : 1)],
      botMove,
      fen: st.chess.fen(),
      status: st.gameStatus,
    });
  }

  private updateGameStatus(st: RoundState) {
    if (st.chess.isCheckmate()) st.gameStatus = "checkmate";
    else if (st.chess.isStalemate()) st.gameStatus = "stalemate";
    else if (st.chess.isDraw()) st.gameStatus = "draw";
    else st.gameStatus = "active";
  }

  private async end(req: http.IncomingMessage, res: http.ServerResponse, st: RoundState, viaDemo = false) {
    if (!viaDemo && !this.isAdmin(req)) return this.send(res, 401, { error: "unauthorized" });
    if (st.ended) return this.send(res, 409, { error: "round already ended" });
    try {
      await this.adapter.endRound(st.roundId);
    } catch {
      return this.send(res, 409, { error: "round could not be ended" });
    }
    st.ended = true;
    this.logger.log("round_ended", { roundId: st.roundId });
    return this.send(res, 200, { roundId: st.roundId, ended: true });
  }

  private async reveal(req: http.IncomingMessage, res: http.ServerResponse, st: RoundState) {
    if (!st.ended) return this.send(res, 409, { error: "round not ended" });
    // Source of truth = the contract's public reveal, NOT backend memory.
    const revealed = await this.adapter.publicReveal(st.roundId);
    if (revealed.seed !== st.seed || revealed.tierRoll !== st.tierRoll) {
      this.logger.log("reveal_mismatch", { roundId: st.roundId });
      return this.send(res, 500, { error: "reveal mismatch" });
    }
    const profile = deriveProfile(revealed.seed, revealed.tierRoll);
    this.logger.log("round_revealed", { roundId: st.roundId });
    return this.send(res, 200, {
      roundId: st.roundId,
      profile: { tier: profile.tier, personality: profile.personality },
      replay: {
        seed: revealed.seed,
        tierRoll: revealed.tierRoll,
        startFen: st.startFen,
        moves: [...st.history],
      },
    });
  }
}
