# CipherMate backend — container image for Railway (works on any Docker host).
# Runtime matches the locally proven environment: Node 24, Hardhat + ts-node,
# @zama-fhe/relayer-sdk. Measured local RSS under a 512 MB cap: ~410 MB.
FROM node:24-bookworm-slim

# Native deps (keccak / secp256k1) normally install from prebuilds; keep a
# compiler toolchain + git in the image so an npm fallback to node-gyp or a
# git-fetched package cannot fail the build.
RUN apt-get update \
 && apt-get install -y --no-install-recommends python3 make g++ git ca-certificates \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# Dependencies first, for layer caching.
COPY package.json package-lock.json ./
RUN npm ci

# Source: contracts/, backend/, types/, scripts/, hardhat.config.ts, tsconfig.json
COPY . .

# Pre-compile contracts at build time so the runtime start command does not
# pay compile time (and does not need write access for artifacts at boot).
RUN npm run compile

ENV NODE_ENV=production

# The host injects PORT; backend/src/main.ts reads process.env.PORT (default 8787).
# Secrets come from env vars only: HOUSE_PRIVATE_KEY, ADMIN_TOKEN,
# CIPHER_CONTRACT_ADDRESS, CIPHER_DEMO_MODE, FRONTEND_ORIGIN.
CMD ["npx", "hardhat", "run", "backend/src/main.ts", "--network", "sepolia"]
