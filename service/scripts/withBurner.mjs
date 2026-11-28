// Runner wrapper: reads the burner private key from the secrets file
// (server-side only) and injects it as BURNER_PK into the child process
// environment. The key is never printed, logged, or written anywhere.
//
// Usage: node scripts/withBurner.mjs <command> [args...]
// Example: node scripts/withBurner.mjs npx hardhat run scripts/deployFinalSepolia.ts --network sepolia

import { spawn } from "child_process";
import { readFileSync } from "fs";
import * as path from "path";
import { fileURLToPath } from "url";

const here = path.dirname(fileURLToPath(import.meta.url));
const secretsPath = path.join(here, "../../.secrets/burner.json");
const parsed = JSON.parse(readFileSync(secretsPath, "utf8"));
const key = parsed.privateKey;
if (!key || !/^0x[0-9a-fA-F]{64}$/.test(key)) {
  console.error("withBurner: secrets file malformed");
  process.exit(1);
}

const [cmd, ...args] = process.argv.slice(2);
if (!cmd) {
  console.error("withBurner: no command given");
  process.exit(1);
}

const child = spawn(cmd, args, {
  stdio: "inherit",
  env: { ...process.env, BURNER_PK: key },
});
child.on("exit", (code) => process.exit(code ?? 1));
