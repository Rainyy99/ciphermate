import "@fhevm/hardhat-plugin";
import "@nomicfoundation/hardhat-chai-matchers";
import "@nomicfoundation/hardhat-ethers";
import "@typechain/hardhat";
import type { HardhatUserConfig } from "hardhat/config";

// House key for the Sepolia signer, from env only — never from this repo:
//   1. HOUSE_PRIVATE_KEY — hosted deployment (Render secret env), the
//      same variable keyStore.ts loads the key from;
//   2. BURNER_PK — local runs, injected by the runner wrapper
//      (scripts/withBurner.mjs), which reads it from
//      ~/workspace/hackathon/zama-ciphermate/.secrets/burner.json.
// The key is never written to this repo or printed anywhere.
const HOUSE_PK: string | undefined = process.env.HOUSE_PRIVATE_KEY ?? process.env.BURNER_PK;
const SEPOLIA_RPC_URL: string = process.env.SEPOLIA_RPC_URL ?? "https://ethereum-sepolia-rpc.publicnode.com";

const config: HardhatUserConfig = {
  defaultNetwork: "hardhat",
  networks: {
    hardhat: {
      chainId: 31337,
    },
    sepolia: {
      accounts: HOUSE_PK ? [HOUSE_PK] : [],
      chainId: 11155111,
      url: SEPOLIA_RPC_URL,
    },
  },
  paths: {
    artifacts: "./artifacts",
    cache: "./cache",
    sources: "./contracts",
    tests: "./test",
  },
  solidity: {
    version: "0.8.27",
    settings: {
      metadata: { bytecodeHash: "none" },
      optimizer: { enabled: true, runs: 800 },
      evmVersion: "cancun",
    },
  },
  typechain: {
    outDir: "types",
    target: "ethers-v6",
  },
};

export default config;
