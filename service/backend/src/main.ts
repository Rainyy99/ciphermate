// Backend entry point — run under the Hardhat runtime in this phase:
//
//   npx hardhat run backend/src/main.ts --network hardhat
//
// Env:
//   CIPHER_CONTRACT_ADDRESS  attach to an existing CipherMate (else deploy)
//   ADMIN_TOKEN              admin token for house-signed endpoints
//                            (hosted deployment; required there)
//   CIPHER_BACKEND_TOKEN     legacy name for the same token — used when
//                            ADMIN_TOKEN is not set (local behaviour)
//   HOUSE_PRIVATE_KEY        house key from env (hosted deployment;
//                            keyStore.ts + hardhat.config.ts). Locally,
//                            CIPHER_HOUSE_KEY_FILE points at the house
//                            secrets file instead — used to VERIFY at
//                            startup that the key matches the house
//                            signer; either way the key never passes
//                            through this code as a logged/printed value.
//   FRONTEND_ORIGIN          comma-separated CORS allow-list for the
//                            frontend origin(s); unset = allow any
//                            origin (the historical local behaviour)
//   PORT                     HTTP port (default 8787; Render injects it)
//
// Sepolia operation reuses the initializeCLIApi pattern from
// app/scripts/runRoundSepolia.ts — later phase.

import { ethers } from "hardhat";
import { HardhatChainAdapter } from "./chain";
import { loadHousePrivateKey } from "./keyStore";
import { BotBackend } from "./server";

async function main() {
  const token = process.env.ADMIN_TOKEN ?? process.env.CIPHER_BACKEND_TOKEN;
  if (!token) throw new Error("ADMIN_TOKEN (or CIPHER_BACKEND_TOKEN) is required");

  // Verify the secrets file's key corresponds to a signer we control,
  // without ever printing the key: compare derived address only.
  const key = await loadHousePrivateKey();
  const keyAddress = new ethers.Wallet(key).address;
  const signers = await ethers.getSigners();
  const house = signers.find((s) => s.address.toLowerCase() === keyAddress.toLowerCase());
  if (!house) throw new Error("house signer not available in this runtime");

  let contract;
  const addr = process.env.CIPHER_CONTRACT_ADDRESS;
  if (addr) {
    contract = await ethers.getContractAt("CipherMate", addr, house);
  } else {
    const factory = await ethers.getContractFactory("CipherMate", house);
    contract = await factory.deploy(house.address, 3600);
    await contract.waitForDeployment();
  }

  const adapter = new HardhatChainAdapter(contract as any, house as any);
  const demoMode = process.env.CIPHER_DEMO_MODE === "1";
  const corsOrigins = (process.env.FRONTEND_ORIGIN ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const backend = new BotBackend({
    adapter,
    adminToken: token,
    corsOrigins: corsOrigins.length > 0 ? corsOrigins : undefined,
    demoMode,
    // Demo rounds are played "by the house address" — a fixed server-side
    // demo player. No player wallet exists in the demo flow by design.
    demoPlayer: demoMode ? (process.env.CIPHER_DEMO_PLAYER ?? house.address) : undefined,
    // Idle expiry for demo rounds, in minutes (default 10): a round with
    // no move for that long is aborted on-chain by the sweeper.
    demoIdleMs: process.env.CIPHER_DEMO_IDLE_MINUTES
      ? Number(process.env.CIPHER_DEMO_IDLE_MINUTES) * 60_000
      : undefined,
  });
  const port = await backend.start(Number(process.env.PORT ?? 8787));
  // eslint-disable-next-line no-console
  console.log(`CipherMate backend listening on ${port}; contract ${await contract.getAddress()}`);
}

main().catch(() => {
  // eslint-disable-next-line no-console
  console.error("backend failed to start");
  process.exit(1);
});
