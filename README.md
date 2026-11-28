# CipherMate

A chess endgame puzzle duel against a mystery bot whose brain you cannot read.

At the start of every round, the CipherMate contract rolls the bot's profile — its difficulty **tier** (Rookie / Fighter / Assassin), its **personality** (Solid / Aggressive / Trickster), and its **move-selection seed** — **encrypted on-chain** with Zama FHE (`FHE.rand`). The profile stays sealed while you play. After the round, the seed is revealed publicly, and anyone can replay the bot's moves from the revealed seed with the open-source deterministic engine to verify the bot played exactly the game its sealed profile dictated.

**BOARD: PUBLIC — MOVES: PUBLIC — BOT: SEALED**

Built for the **Zama Developer Program Season 5 — Confidential Gaming**.

## Play it live

**https://ciphermate-eta.vercel.app**

You are always White; the bot is Black. Pick one of three endgame puzzles (The Net, Rook Guillotine, The Long Hunt), press **START ROUND**, and play to mate. The panel on the right shows what the explorer sees: the round's ciphertext handles and phase — never the profile. When the round ends, press **REVEAL THE BOT**: the profile is decrypted publicly on-chain, and **VERIFY REPLAY** re-runs the deterministic engine from the revealed seed and checks every bot move.

The live demo runs on Ethereum Sepolia. All demo visitors play as one shared on-chain demo player (the house address); a demo start automatically closes any previous visitor's unfinished round through the contract's own recorded abort/reveal paths, so a stranded round never blocks the next player.

## Contract (Sepolia)

| | |
|---|---|
| Address | `0xc98BC192c0Fafaba7f567F90229A9465351eCf8c` |
| Explorer | https://sepolia.etherscan.io/address/0xc98BC192c0Fafaba7f567F90229A9465351eCf8c |
| Deploy tx | https://sepolia.etherscan.io/tx/0x38b73596dd1e39d63fc322d03c05a51ae1d7e302ab00c1690dbca6c4d10eeef1 |
| Source | `service/contracts/CipherMate.sol` in this repo |
| House (deployer + bot operator) | `0x3B88f93f369165945f08fDf94cb201a52975fa8c` |

## How it works

1. **Encrypted roll (on-chain).** `startRound` rolls one `euint32` seed with `FHE.randEuint32()` inside the contract. The seed is stored only as a ciphertext handle. The contract grants decryption access (`FHE.allow`) to the house address only — never to the player. Tier, personality, and move choices are all derived deterministically from this single seed by a published function, so one revealed seed opens the whole profile.
2. **The bot plays (off-chain backend).** A small backend service holds the house key (server-side only — it never ships to the browser). It decrypts the seed as the house, derives the profile, and plays Black with a deterministic engine: `chooseBotMove(seed, FEN, moveIndex)` is a pure function, so the same seed and position always produce the same move. The frontend receives only the bot's moves.
3. **Public reveal (on-chain).** At round end the contract calls `FHE.makePubliclyDecryptable(seed)`. Anyone can then fetch the cleartext seed + KMS decryption proof from the Zama relayer (`publicDecrypt`), and `finalizeReveal` locks the seed on-chain after `FHE.checkSignatures` verifies the proof against the ciphertext handle. A forged reveal reverts.
4. **Replay verification (anyone).** With the seed public and the engine open-source, anyone can re-derive the profile and replay every bot move against the recorded game. The frontend's VERIFY REPLAY button does exactly this and reports ACCEPTED only if every move matches.

The chess itself is deliberately **not** encrypted and **not** on-chain: the board, the puzzles, and every move are public plaintext. The only confidential state is the bot profile — that is the game.

## Repository layout

- **Repo root** — the static frontend (Neo-Brutalist build, vanilla ES modules + chess.js). `config.js` points it at the house backend and the Sepolia contract.
- **`service/`** — the Hardhat project: `contracts/CipherMate.sol`, the house backend (`backend/src/`, TypeScript), and the test suites. See `service/README.md` for backend deployment details.

## Run it locally

Frontend (plays against the live Sepolia backend configured in `config.js`):

```bash
# from the repo root — any static server works
python3 -m http.server 8000
# open http://localhost:8000
```

Backend + contract (from `service/`):

```bash
cd service
npm ci
npm run compile

# run the house backend against Sepolia (house key only via env, never commit it)
HOUSE_PRIVATE_KEY=0x… ADMIN_TOKEN=… \
CIPHER_CONTRACT_ADDRESS=0xc98BC192c0Fafaba7f567F90229A9465351eCf8c \
CIPHER_DEMO_MODE=1 \
npx hardhat run backend/src/main.ts --network sepolia
```

## Tests

72 tests, all passing:

| Suite | Count | What it covers |
|---|---|---|
| Contracts | 29 | Phase machine (None → Active → Ended → Revealed / Aborted), house-hijack / mid-round force-reveal / tier-grinding guards, reveal signature checks incl. forged-reveal rejection |
| Backend | 25 | Profile derivation, deterministic move choice, demo self-heal (stranded-round cleanup), warm-up abort retry/logging |
| Frontend | 10 | Puzzle solutions, verifier accept/reject, UI state flow |
| API | 8 | Demo round lifecycle endpoints, rate limiting |

```bash
cd service
npx hardhat test                                   # contracts
npx hardhat test backend/test/backendBugTest.ts    # backend
```

## Honest limits

These are stated plainly, by design:

- **Only the bot profile is encrypted.** The board, the puzzles, and all moves are public. CipherMate does not hide the game — it hides the opponent.
- **The operator can read the profile early, but cannot change it.** The house holds the decryption allowance, so the operator *could* peek at a round's tier/seed before the reveal. What the operator cannot do is alter it: the roll happens on-chain at `startRound`, the ciphertext is locked from that moment, and after the public reveal anyone can replay the round and catch any bot move that did not come from the sealed seed. Fairness is enforced by the reveal + replay, not by trusting the operator's eyes.
- **The house cannot be forced to play.** If the house refuses to serve a round, that round stalls — but it cannot stall silently or lock anyone else out: rounds have an on-chain deadline with a permissionless post-deadline close, and every abort is permanently recorded on-chain (`abortsOf` is public).
- **Open debt U1 — the move endpoint has no player authentication yet.** Anyone who can reach the backend can submit moves for an open round (a session-level nuisance/DoS), but it cannot leak or change the sealed profile. Per-player EIP-712 move signatures are the planned fix.
- **Open debt U2 — the admin token is a single static shared secret.** Admin routes (non-demo round start/end) rely on one shared token rather than per-operator credentials. Demo mode exists precisely so this token never ships to a browser.
- **Warm-up caveat.** The backend warms its FHE decryption session at boot, but a cold session's first decrypt after a restart can still be slow: the first demo start after a backend restart can take on the order of ±49 seconds end-to-end. Subsequent starts and moves take seconds. `/health` reports `sessionWarm` honestly.

## Links

- Live demo: https://ciphermate-eta.vercel.app
- Backend health: https://ciphermate-production.up.railway.app/health
- Contract: https://sepolia.etherscan.io/address/0xc98BC192c0Fafaba7f567F90229A9465351eCf8c
- Announcement: https://x.com/Rainyyy66/status/2126622822579765622

Fonts (Archivo Black, Space Mono) load from the Google Fonts CDN; all other assets are self-contained in this repo.
