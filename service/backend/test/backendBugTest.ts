// BUGTEST-02 — adversarial suite for the CipherMate bot backend (Fase 2).
//
// Layers covered, one by one:
//   A. Profile derivation + engine purity + independent verifier (no chain)
//   B. Warmup timing measurement (mock FHEVM, numbers reported as-is)
//   C. HTTP + mock-chain integration, adversarial:
//      auth, double-start, illegal moves, unknown/ended rounds,
//      reveal gating, bot-move correctness against the REAL seed
//   D. Leak sweep (every response body + all server logs, pre-reveal)
//      and key custody (grep of backend sources, secrets file not copied)
//
// The test itself reads the house seed through DIRECT chain access as the
// house signer (fhevm.userDecryptEuint) — never through the backend API —
// so "the backend never exposed it" is checked against a known value.

import { CipherMate, CipherMate__factory } from "../../types";
import { FhevmType } from "@fhevm/hardhat-plugin";
import { HardhatEthersSigner } from "@nomicfoundation/hardhat-ethers/signers";
import { expect } from "chai";
import { Chess } from "chess.js";
import { ethers, fhevm } from "hardhat";
import * as fs from "fs";
import * as path from "path";

import { HardhatChainAdapter } from "../src/chain";
import { chooseBotMove, uciOf } from "../src/engine";
import { loadHousePrivateKey } from "../src/keyStore";
import { PERSONALITIES, TIERS, deriveProfile } from "../src/profile";
import { getPuzzle } from "../src/puzzles";
import { BotBackend, createLogger, type Logger } from "../src/server";
import { verifyReplay } from "../src/verifier";

const TOKEN = "test-admin-token";
const BACKEND_DIR = path.join(__dirname, "..");
const SECRETS_FILE = path.join(process.env.HOME!, "workspace/hackathon/zama-ciphermate/.secrets/burner.json");
const BURNER_ADDRESS = "0x3B88f93f369165945f08fDf94cb201a52975fa8c";

type Signers = { deployer: HardhatEthersSigner; house: HardhatEthersSigner; player: HardhatEthersSigner; player2: HardhatEthersSigner };
let signers: Signers;
let factory: CipherMate__factory;

async function freshContract(): Promise<CipherMate> {
  return (await factory.deploy(signers.house.address, 3600)) as CipherMate;
}

async function houseDecrypt(c: CipherMate, roundId: bigint): Promise<{ seed: number; tierRoll: number }> {
  const addr = await c.getAddress();
  const seed = await fhevm.userDecryptEuint(FhevmType.euint32, await c.getSeed(roundId), addr, signers.house);
  const tierRoll = await fhevm.userDecryptEuint(FhevmType.euint8, await c.getTierRoll(roundId), addr, signers.house);
  return { seed: Number(seed), tierRoll: Number(tierRoll) };
}

// Root-level setup: runs before every suite in this file.
before(async function () {
  const s = await ethers.getSigners();
  signers = { deployer: s[0], house: s[1], player: s[2], player2: s[3] };
  factory = (await ethers.getContractFactory("CipherMate")) as CipherMate__factory;
});

// ---------------------------------------------------------------------------
// A. Pure derivation / engine / verifier
// ---------------------------------------------------------------------------

describe("BUGTEST-02 A — derivation, engine purity, verifier", function () {
  this.timeout(300000);

  it("deriveProfile is deterministic and total over the input space", function () {
    for (const seed of [0, 1, 42, 1605354780, 329076732, 0xffffffff]) {
      for (let roll = 0; roll <= 3; roll++) {
        const a = deriveProfile(seed, roll);
        const b = deriveProfile(seed, roll);
        expect(a).to.deep.eq(b);
        expect(TIERS).to.include(a.tier);
        expect(PERSONALITIES).to.include(a.personality);
        if (roll < 3) expect(a.tierIndex).to.eq(roll); // direct mapping, documented
      }
    }
  });

  it("chooseBotMove is a pure function: same (seed, fen, profile, index) -> same move, twice", function () {
    const fen = getPuzzle(1).fen;
    const profile = deriveProfile(1605354780, 2);
    const m1 = chooseBotMove(1605354780, fen, profile, 0);
    const m2 = chooseBotMove(1605354780, fen, profile, 0);
    expect(m1.uci).to.eq(m2.uci);
    // and for every tier:
    for (let roll = 0; roll <= 3; roll++) {
      const p = deriveProfile(42, roll);
      const x = chooseBotMove(42, fen, p, 0);
      const y = chooseBotMove(42, fen, p, 0);
      expect(x.uci).to.eq(y.uci);
    }
  });

  /** Simulate a short game: player takes the first legal move, bot answers via the engine. */
  function simulate(seed: number, tierRoll: number, plies: number): { startFen: string; moves: string[] } {
    const startFen = getPuzzle(1).fen;
    const chess = new Chess(startFen);
    const profile = deriveProfile(seed, tierRoll);
    const moves: string[] = [];
    let botIdx = 0;
    for (let i = 0; i < plies && !chess.isGameOver(); i++) {
      if (i % 2 === 0) {
        const legal = chess.moves({ verbose: true });
        chess.move(legal[0]);
        moves.push(uciOf(legal[0]));
      } else {
        const bot = chooseBotMove(seed, chess.fen(), profile, botIdx++);
        chess.move(bot.move);
        moves.push(bot.uci);
      }
    }
    return { startFen, moves };
  }

  it("verifier ACCEPTS an honest replay (seed + history only)", function () {
    const { startFen, moves } = simulate(1605354780, 2, 6);
    const res = verifyReplay({ seed: 1605354780, tierRoll: 2, startFen, moves });
    expect(res.ok).to.eq(true);
    expect(res.checkedBotMoves).to.eq(3);
    expect(res.profile.tier).to.eq(deriveProfile(1605354780, 2).tier);
  });

  it("[BUG] verifier REJECTS a history with ONE bot move replaced", function () {
    const { startFen, moves } = simulate(1605354780, 2, 6);
    // Find the first bot turn that had a genuine alternative. (Fase 3
    // fixture note: the curated mate-in-2 puzzle's FIRST bot reply is
    // forced — exactly one legal move — so the tamper target is the
    // first bot turn with an alternative; the assertions are unchanged.)
    const chess = new Chess(startFen);
    let tampered: string[] | null = null;
    let expected = "";
    for (let ply = 0; ply < moves.length; ply++) {
      if (ply % 2 === 1) {
        const alternatives = chess.moves({ verbose: true }).map(uciOf).filter((u) => u !== moves[ply]);
        if (alternatives.length >= 1) {
          tampered = [...moves.slice(0, ply), alternatives[0]];
          expected = moves[ply];
          break;
        }
      }
      chess.move(moves[ply]);
    }
    expect(tampered, "no bot turn with an alternative legal move").to.not.eq(null);
    const res = verifyReplay({ seed: 1605354780, tierRoll: 2, startFen, moves: tampered! });
    expect(res.ok).to.eq(false);
    expect(res.mismatches).to.have.lengthOf(1);
    expect(res.mismatches[0].expected).to.eq(expected);
  });

  it("[BUG] verifier REJECTS a wrong claimed tier / personality for the same seed", function () {
    const { startFen, moves } = simulate(42, 0, 4);
    const profile = deriveProfile(42, 0);
    const wrongTier = TIERS.find((t) => t !== profile.tier)!;
    const wrongPers = PERSONALITIES.find((p) => p !== profile.personality)!;
    expect(verifyReplay({ seed: 42, tierRoll: 0, startFen, moves, claimedTier: wrongTier }).ok).to.eq(false);
    expect(verifyReplay({ seed: 42, tierRoll: 0, startFen, moves, claimedPersonality: wrongPers }).ok).to.eq(false);
    expect(verifyReplay({ seed: 42, tierRoll: 0, startFen, moves, claimedTier: profile.tier }).ok).to.eq(true);
  });

  it("[BUG] verifier REJECTS a history containing an illegal move", function () {
    const { startFen, moves } = simulate(42, 1, 2);
    const bad = [...moves, "a1a8"]; // not a legal continuation
    expect(verifyReplay({ seed: 42, tierRoll: 1, startFen, moves: bad }).ok).to.eq(false);
  });
});

// ---------------------------------------------------------------------------
// B. Warmup measurement (mock — numbers as measured, no Sepolia claims)
// ---------------------------------------------------------------------------

describe("BUGTEST-02 B — decrypt timing: cold vs warm (mock FHEVM)", function () {
  this.timeout(300000);

  it("measures first userDecrypt vs subsequent ones in a fresh session", async function () {
    const c = await freshContract();
    await (await c.connect(signers.house).startRound(signers.player.address, 1)).wait();
    const id = (await c.roundCount()) as bigint;
    const addr = await c.getAddress();
    const t0 = Date.now();
    await fhevm.userDecryptEuint(FhevmType.euint32, await c.getSeed(id), addr, signers.house);
    const coldMs = Date.now() - t0;
    const t1 = Date.now();
    await fhevm.userDecryptEuint(FhevmType.euint8, await c.getTierRoll(id), addr, signers.house);
    const warmMs = Date.now() - t1;
    const t2 = Date.now();
    await fhevm.userDecryptEuint(FhevmType.euint32, await c.getSeed(id), addr, signers.house);
    const warm2Ms = Date.now() - t2;
    // eslint-disable-next-line no-console
    console.log(`    [warmup-measure] mock cold=${coldMs}ms warm=${warmMs}ms warm2=${warm2Ms}ms (mock timings; Sepolia cold was 225s — NOT reproduced by the mock)`);
    expect(coldMs).to.be.gte(0);
    expect(warmMs).to.be.gte(0);
  });
});

// ---------------------------------------------------------------------------
// C + D. HTTP integration, leak sweep, custody
// ---------------------------------------------------------------------------

describe("BUGTEST-02 C/D — backend HTTP, leak sweep, custody", function () {
  this.timeout(900000);
  let contract: CipherMate;
  let backend: BotBackend;
  let logger: Logger;
  let base: string;
  let roundId: number;
  let knownSeed = -1;
  let knownTierRoll = -1;
  const preRevealBodies: string[] = [];

  async function call(method: string, p: string, opts: { token?: string; json?: unknown } = {}, track = true) {
    const res = await fetch(base + p, {
      method,
      headers: {
        "content-type": "application/json",
        ...(opts.token ? { "x-admin-token": opts.token } : {}),
      },
      body: opts.json !== undefined ? JSON.stringify(opts.json) : undefined,
    });
    const text = await res.text();
    if (track) preRevealBodies.push(text);
    let json: any = null;
    try {
      json = JSON.parse(text);
    } catch {
      /* leave null */
    }
    return { status: res.status, text, json };
  }

  before(async function () {
    contract = await freshContract();
    const adapter = new HardhatChainAdapter(contract, signers.house);
    logger = createLogger();
    backend = new BotBackend({ adapter, adminToken: TOKEN, logger });
    const port = await backend.start(0);
    base = `http://127.0.0.1:${port}`;
  });

  after(async function () {
    await backend.stop();
  });

  it("health: session is warm after start, and health exposes no profile material", async function () {
    const r = await call("GET", "/health");
    expect(r.status).to.eq(200);
    expect(r.json.sessionWarm).to.eq(true);
    expect(r.json.warmupMs).to.be.a("number");
    // eslint-disable-next-line no-console
    console.log(`    [warmup-measure] backend warmup decrypt (mock) = ${r.json.warmupMs}ms`);
    expect(r.text).to.not.match(/Rookie|Fighter|Assassin|Aggressive|Solid|Trickster/);
  });

  it("[BUG] POST /rounds without the admin token is refused AND starts nothing on-chain", async function () {
    const before = await contract.roundCount();
    const r = await call("POST", "/rounds", { json: { player: signers.player.address, puzzleId: 1 } });
    expect(r.status).to.eq(401);
    const r2 = await call("POST", "/rounds", { token: "wrong-token", json: { player: signers.player.address, puzzleId: 1 } });
    expect(r2.status).to.eq(401);
    expect(await contract.roundCount()).to.eq(before);
  });

  it("POST /rounds with the token starts a round; response shape carries NO profile fields", async function () {
    const r = await call("POST", "/rounds", { token: TOKEN, json: { player: signers.player.address, puzzleId: 1 } });
    expect(r.status).to.eq(201);
    expect(Object.keys(r.json).sort()).to.deep.eq(["fen", "puzzleId", "roundId", "status"]);
    roundId = r.json.roundId;
    expect(r.json.fen).to.eq(getPuzzle(1).fen);
    // Learn the real seed directly from the chain, as the house:
    const prof = await houseDecrypt(contract, BigInt(roundId));
    knownSeed = prof.seed;
    knownTierRoll = prof.tierRoll;
    expect(knownSeed).to.be.gte(0);
  });

  it("[BUG] double start for the same player (round still Active) is refused by the contract and surfaces as a generic 409", async function () {
    const r = await call("POST", "/rounds", { token: TOKEN, json: { player: signers.player.address, puzzleId: 2 } });
    expect(r.status).to.eq(409);
    expect(r.json).to.deep.eq({ error: "round could not be started" });
  });

  it("[BUG] illegal player move is rejected and the position is unchanged", async function () {
    const before = await call("GET", `/rounds/${roundId}`);
    const r = await call("POST", `/rounds/${roundId}/move`, { json: { move: "g1h3" } }); // king cannot jump two squares
    expect(r.status).to.eq(400);
    const after = await call("GET", `/rounds/${roundId}`);
    expect(after.json.fen).to.eq(before.json.fen);
    expect(after.json.history).to.deep.eq([]);
  });

  it("legal player move: bot answers with EXACTLY the move the revealed seed will later prove", async function () {
    const chess = new Chess(getPuzzle(1).fen);
    const first = chess.moves({ verbose: true })[0];
    const playerUci = uciOf(first);
    chess.move(first);
    const fenAfterPlayer = chess.fen();
    const r = await call("POST", `/rounds/${roundId}/move`, { json: { move: playerUci } });
    expect(r.status).to.eq(200);
    expect(r.json.playerMove).to.eq(playerUci);
    expect(r.json.botMove).to.be.a("string");
    const profile = deriveProfile(knownSeed, knownTierRoll);
    const expected = chooseBotMove(knownSeed, fenAfterPlayer, profile, 0);
    expect(r.json.botMove).to.eq(expected.uci);
    const state = await call("GET", `/rounds/${roundId}`);
    expect(state.json.history).to.deep.eq([playerUci, r.json.botMove]);
  });

  it("[BUG] move for a round that does not exist -> 404; reveal before end -> 409, both generic", async function () {
    const r = await call("POST", "/rounds/9999/move", { json: { move: "e2e4" } });
    expect(r.status).to.eq(404);
    const rv = await call("GET", `/rounds/${roundId}/reveal`);
    expect(rv.status).to.eq(409);
    expect(rv.json).to.deep.eq({ error: "round not ended" });
  });

  it("SAN input is accepted on a second player's round", async function () {
    const start = await call("POST", "/rounds", { token: TOKEN, json: { player: signers.player2.address, puzzleId: 1 } });
    expect(start.status).to.eq(201);
    const id2 = start.json.roundId;
    const chess = new Chess(getPuzzle(1).fen);
    const san = chess.moves()[0];
    const r = await call("POST", `/rounds/${id2}/move`, { json: { move: san } });
    expect(r.status).to.eq(200);
    expect(r.json.botMove).to.be.a("string");
    // leave this round Active; it does not interfere with round 1's flow.
  });

  it("[BUG] end without token -> 401; end with token -> 200; move after end -> 409; second end -> 409", async function () {
    const noTok = await call("POST", `/rounds/${roundId}/end`, {});
    expect(noTok.status).to.eq(401);
    const ok = await call("POST", `/rounds/${roundId}/end`, { token: TOKEN });
    expect(ok.status).to.eq(200);
    const mv = await call("POST", `/rounds/${roundId}/move`, { json: { move: "f2f3" } });
    expect(mv.status).to.eq(409);
    const again = await call("POST", `/rounds/${roundId}/end`, { token: TOKEN });
    expect(again.status).to.eq(409);
  });

  it("reveal after end: profile + replay come from the CONTRACT and the independent verifier ACCEPTS them", async function () {
    const r = await call("GET", `/rounds/${roundId}/reveal`, {}, false); // not tracked: post-reveal body may contain the profile
    expect(r.status).to.eq(200);
    const expectedProfile = deriveProfile(knownSeed, knownTierRoll);
    expect(r.json.profile).to.deep.eq({ tier: expectedProfile.tier, personality: expectedProfile.personality });
    expect(r.json.replay.seed).to.eq(knownSeed);
    expect(r.json.replay.tierRoll).to.eq(knownTierRoll);
    expect(r.json.replay.startFen).to.eq(getPuzzle(1).fen);
    const v = verifyReplay({ ...r.json.replay, claimedTier: r.json.profile.tier, claimedPersonality: r.json.profile.personality });
    expect(v.ok).to.eq(true);
    expect(v.checkedBotMoves).to.eq(1);
    // The on-chain record agrees (clear values locked by finalizeReveal):
    const rec = await contract.getRound(roundId);
    expect(Number(rec.clearSeed)).to.eq(knownSeed);
  });

  it("[BUG] LEAK SWEEP: no pre-reveal response body contains the seed, tier, personality, or profile fields", function () {
    const blob = preRevealBodies.join("\n");
    expect(knownSeed).to.be.gte(0); // sweep is meaningless without a known seed
    expect(blob).to.not.include(String(knownSeed));
    expect(blob).to.not.include('"tier"');
    expect(blob).to.not.include('"personality"');
    expect(blob).to.not.include('"seed"');
    for (const t of TIERS) expect(blob).to.not.include(t);
    for (const p of PERSONALITIES) expect(blob).to.not.include(p);
  });

  it("[BUG] LOG SWEEP: server logs contain no seed, tier, personality, or key material", function () {
    const blob = logger.entries.join("\n");
    expect(blob).to.not.include(String(knownSeed));
    for (const t of TIERS) expect(blob).to.not.include(t);
    for (const p of PERSONALITIES) expect(blob).to.not.include(p);
    expect(blob).to.not.match(/0x[0-9a-fA-F]{64}/);
  });

  it("[BUG] CUSTODY: no private key in backend sources, secrets file not copied, key loads only via keyStore", async function () {
    const srcDir = path.join(BACKEND_DIR, "src");
    const files = fs.readdirSync(srcDir).filter((f) => f.endsWith(".ts"));
    const key = JSON.parse(fs.readFileSync(SECRETS_FILE, "utf8")).privateKey as string;
    const filesWithPrivateKeyField: string[] = [];
    for (const f of files) {
      const content = fs.readFileSync(path.join(srcDir, f), "utf8");
      expect(content, `${f} must not contain a raw key literal`).to.not.match(/0x[0-9a-fA-F]{64}/);
      expect(content, `${f} must not contain the house key`).to.not.include(key);
      if (/(?<![A-Za-z])privateKey/.test(content)) filesWithPrivateKeyField.push(f);
    }
    // Only the loader module may even mention the field:
    expect(filesWithPrivateKeyField).to.deep.eq(["keyStore.ts"]);
    // The secrets file itself was NOT copied anywhere under backend/:
    const allBackendFiles: string[] = [];
    const walk = (d: string) => {
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        if (e.name === "node_modules") continue;
        const p = path.join(d, e.name);
        if (e.isDirectory()) walk(p);
        else allBackendFiles.push(e.name);
      }
    };
    walk(BACKEND_DIR);
    expect(allBackendFiles).to.not.include("burner.json");
    // The loader works and yields the burner's key — verified by ADDRESS only:
    const loaded = await loadHousePrivateKey();
    expect(new ethers.Wallet(loaded).address).to.eq(BURNER_ADDRESS);
    // Loading produced no log lines and no leak into the server log:
    expect(logger.entries.join("\n")).to.not.include(loaded);
  });
});

// ---------------------------------------------------------------------------
// E. Demo self-heal — the shared demo player must never stay stranded.
//
// Live Sepolia evidence (HOSTING-RAILWAY-01): all demo visitors share ONE
// on-chain player (the house/demo address) and the contract's B3 guard
// refuses a new start while that player's previous round is
// non-terminal. The warmup bootstrap round was once left Active (its
// abort failure was silently swallowed) and blocked every demo start.
// The fix is backend-side cleanup through the contract's own paths.
// ---------------------------------------------------------------------------

describe("BUGTEST-02 E — demo self-heal (shared demo player)", function () {
  this.timeout(900000);
  let contract: CipherMate;
  let adapter: HardhatChainAdapter;
  let backend: BotBackend;
  let base: string;

  async function call(method: string, p: string, json?: unknown) {
    const res = await fetch(base + p, {
      method,
      headers: { "content-type": "application/json" },
      body: json !== undefined ? JSON.stringify(json) : undefined,
    });
    const text = await res.text();
    let parsed: any = null;
    try {
      parsed = JSON.parse(text);
    } catch {
      /* leave null */
    }
    return { status: res.status, json: parsed };
  }

  before(async function () {
    contract = await freshContract();
    adapter = new HardhatChainAdapter(contract, signers.house);
    backend = new BotBackend({
      adapter,
      adminToken: TOKEN,
      logger: createLogger(),
      demoMode: true,
      demoPlayer: signers.house.address, // production shape: demo player == house
      demoRateLimitPerMin: 60,
    });
    const port = await backend.start(0);
    base = `http://127.0.0.1:${port}`;
  });

  after(async function () {
    await backend.stop();
  });

  it("ensurePlayerFree: no rounds -> none; Active -> recorded abort; terminal -> none", async function () {
    const none = await adapter.ensurePlayerFree(signers.player.address);
    expect(none.action).to.eq("none");
    expect(none.cleanedRoundId).to.eq(0);

    await (await contract.connect(signers.house).startRound(signers.player.address, 1)).wait();
    const id = Number(await contract.roundCount());
    expect(Number(await contract.phaseOf(id))).to.eq(1); // Active

    const cleaned = await adapter.ensurePlayerFree(signers.player.address);
    expect(cleaned.action).to.eq("aborted");
    expect(cleaned.cleanedRoundId).to.eq(id);
    expect(cleaned.txHash).to.match(/^0x[0-9a-fA-F]{64}$/);
    expect(Number(await contract.phaseOf(id))).to.eq(4); // Aborted — recorded on-chain

    const again = await adapter.ensurePlayerFree(signers.player.address);
    expect(again.action).to.eq("none");
    expect(again.cleanedRoundId).to.eq(id);
  });

  it("ensurePlayerFree: Ended -> completed through the public reveal path", async function () {
    await (await contract.connect(signers.house).startRound(signers.player2.address, 1)).wait();
    const id = Number(await contract.roundCount());
    await (await contract.connect(signers.house).endRound(id)).wait();
    expect(Number(await contract.phaseOf(id))).to.eq(2); // Ended

    const cleaned = await adapter.ensurePlayerFree(signers.player2.address);
    expect(cleaned.action).to.eq("revealed");
    expect(cleaned.cleanedRoundId).to.eq(id);
    expect(cleaned.txHash).to.match(/^0x[0-9a-fA-F]{64}$/);
    expect(Number(await contract.phaseOf(id))).to.eq(3); // Revealed
  });

  it("[BUG] HTTP demo: a stranded ACTIVE demo round does not block the next demo start", async function () {
    const a = await call("POST", "/demo/rounds", { puzzleId: 1 });
    expect(a.status).to.eq(201);
    const idA = a.json.roundId;
    // Visitor A walks away mid-round (no end, no reveal). Visitor B:
    const b = await call("POST", "/demo/rounds", { puzzleId: 2 });
    expect(b.status).to.eq(201); // would be 409 without the self-heal
    expect(b.json.roundId).to.not.eq(idA);
    expect(Number(await contract.phaseOf(idA))).to.eq(4); // A was abort-closed on-chain
  });

  it("[BUG] HTTP demo: an ENDED-but-unrevealed demo round does not block the next demo start", async function () {
    const list = await call("GET", "/health");
    expect(list.status).to.eq(200);
    // Current demo round = the one started in the previous test. End it
    // through the demo route, then DON'T reveal — the next start must
    // complete its reveal via preclean.
    const cur = Number(await contract.currentRoundOf(signers.house.address));
    const end = await call("POST", `/demo/rounds/${cur}/end`);
    expect(end.status).to.eq(200);
    expect(Number(await contract.phaseOf(cur))).to.eq(2); // Ended

    const next = await call("POST", "/demo/rounds", { puzzleId: 3 });
    expect(next.status).to.eq(201);
    expect(Number(await contract.phaseOf(cur))).to.eq(3); // Revealed by preclean

    // The revealed round still serves its reveal from the API:
    const rv = await call("GET", `/rounds/${cur}/reveal`);
    expect(rv.status).to.eq(200);
    expect(rv.json.profile.tier).to.be.a("string");

    // Leave the demo player free for whatever runs next:
    const endLast = await call("POST", `/demo/rounds/${next.json.roundId}/end`);
    expect(endLast.status).to.eq(200);
    const rvLast = await call("GET", `/rounds/${next.json.roundId}/reveal`);
    expect(rvLast.status).to.eq(200);
  });

  it("[BUG] warmup abort failure: retried once, LOGGED, and a surviving failure throws (no silent catch)", async function () {
    const events: string[] = [];
    const collect = (event: string) => events.push(event);

    class FlakyAbortAdapter extends HardhatChainAdapter {
      failuresLeft: number;
      constructor(c: CipherMate, failures: number) {
        super(c, signers.house, collect);
        this.failuresLeft = failures;
        this.abortRetryDelayMs = 0; // keep the suite fast; production default is 2000
      }
      protected async sendAbortTx(roundId: number): Promise<string> {
        if (this.failuresLeft > 0) {
          this.failuresLeft--;
          throw new Error("injected abort failure");
        }
        return super.sendAbortTx(roundId);
      }
    }

    // One transient failure -> retry succeeds, failure was logged once,
    // and the bootstrap round really is Aborted on-chain.
    const c1 = await freshContract();
    const flaky = new FlakyAbortAdapter(c1, 1);
    const w = await flaky.warmupDecrypt();
    expect(w.roundId).to.be.gte(1);
    expect(Number(await c1.phaseOf(w.roundId))).to.eq(4);
    expect(events.filter((e) => e === "warmup_abort_failed")).to.have.lengthOf(1);

    // Persistent failure -> warmupDecrypt THROWS after exactly one
    // retry, and both failures were logged (nothing swallowed).
    events.length = 0;
    const c2 = await freshContract();
    const doomed = new FlakyAbortAdapter(c2, 99);
    let threw = false;
    try {
      await doomed.warmupDecrypt();
    } catch {
      threw = true;
    }
    expect(threw).to.eq(true);
    expect(events.filter((e) => e === "warmup_abort_failed")).to.have.lengthOf(2);
  });
});
