# CipherMate — Bot Backend (Render deployment package)

The house bot service for CipherMate (Zama FHEVM, Sepolia). It holds the
house signer, starts rounds on-chain, decrypts each round's encrypted
bot profile (seed + tier roll) as the house, plays the bot's moves
off-chain with a deterministic engine, and serves the public reveal from
the contract after a round ends. The board is public; only the bot
profile is encrypted — see the main project docs for the full design.

This folder is a self-contained copy of the backend from the project
monorepo (`app/`), adapted minimally for hosting on Render's free plan:

| Adaptation | Where |
|---|---|
| `PORT` read from env (Render injects it), fallback 8787 | `backend/src/main.ts` (already supported) |
| House key from `HOUSE_PRIVATE_KEY` env, fallback to the local `.secrets` file | `backend/src/keyStore.ts`, `hardhat.config.ts` |
| Admin token from `ADMIN_TOKEN` env, fallback to `CIPHER_BACKEND_TOKEN` | `backend/src/main.ts` |
| CORS allow-list from `FRONTEND_ORIGIN` env; unset = historical `*` | `backend/src/main.ts`, `backend/src/server.ts` |

Local behaviour is unchanged when the new env vars are not set.

## Deploy on Render

1. Push this folder as its own Git repository (its root is the repo
   root — `render.yaml` lives here).
2. In Render: **New → Blueprint**, select the repo. Render reads
   `render.yaml` and creates the `ciphermate-backend` web service
   (free plan).
3. Set the env vars marked `sync: false` in the dashboard (below) —
   most importantly `HOUSE_PRIVATE_KEY`. **The key goes only into
   Render's env store. Never commit it, never paste it into any file
   in this repo.**
4. Deploy. Build runs `npm ci && npm run compile`; start runs the
   backend under the Hardhat runtime against Sepolia:
   `npx hardhat run backend/src/main.ts --network sepolia`.
5. Point the frontend's `backendUrl` at the Render URL
   (`https://ciphermate-backend.onrender.com` or your service name).

## Environment variables

| Var | Required | Source / notes |
|---|---|---|
| `HOUSE_PRIVATE_KEY` | **yes** | House (burner) key, hex `0x…`. Dashboard only, `sync: false`. |
| `ADMIN_TOKEN` | **yes** | Token for `POST /rounds` and `POST /rounds/:id/end`. `generateValue: true` in `render.yaml`, or set your own. |
| `CIPHER_CONTRACT_ADDRESS` | yes | `0xc98BC192c0Fafaba7f567F90229A9465351eCf8c` (final contract, Sepolia). Without it the backend deploys a fresh contract — not wanted in production. |
| `CIPHER_DEMO_MODE` | for the public demo | `1` enables the token-less, rate-limited demo routes the Vercel frontend uses. |
| `FRONTEND_ORIGIN` | recommended | `https://ciphermate-eta.vercel.app` — CORS allow-list (comma-separated if several). |
| `NODE_ENV` | no | `production`. |
| `SEPOLIA_RPC_URL` | no | Overrides the default public Sepolia RPC in `hardhat.config.ts`. |
| `PORT` | — | Injected by Render automatically; do not set. |

## Free-plan behaviour: sleep + warm-up

- The free service **spins down after ~15 minutes without traffic**
  (512 MB RAM while running). The next request wakes it; expect the
  first hit to take on the order of a minute (platform boot).
- On every boot the backend **warms the FHE decryption session** with
  one real userDecrypt (a dedicated bootstrap round for the house,
  closed by a recorded on-chain abort — the warm-up is not hidden).
  On Sepolia a cold session's first decrypt was measured at ~225 s
  once vs ~3.5–6.5 s warm; `/health` reports `sessionWarm` and
  `warmupMs`, so a judge (or an uptime ping) can tell when the bot is
  actually ready to play, not just when the port is open.
- Round state is in-memory: a spin-down or restart drops unfinished
  rounds (their on-chain records remain, and unfinished rounds can be
  closed after the round deadline via the contract's permissionless
  path). Finished/revealed rounds are always re-readable from the
  contract.

## Tests

```bash
npm ci
npx hardhat test backend/test/backendBugTest.ts   # BUGTEST-02, 20 tests
```

Local server (mock chain):

```bash
node scripts/withBurner.mjs npx hardhat run backend/src/main.ts --network hardhat
# wrapper injects the house key from the local .secrets file as env;
# set CIPHER_BACKEND_TOKEN (or ADMIN_TOKEN) first.
```

## Honest limits (carried from the project docs)

- The operator can *read* a round's profile early (the house holds the
  ACL allow + key) but cannot *change* it — the ciphertext is locked
  on-chain at `startRound`, and every bot move is verifiable afterwards
  by replaying from the publicly revealed seed.
- The move endpoint has no per-player authentication yet (known debt
  U1: session-level nuisance only, no profile leak), and the admin
  token is a single shared secret (U2). Demo mode exists so the token
  never ships to a browser.
