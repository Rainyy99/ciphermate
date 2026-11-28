// House key custody.
//
// Two sources, in priority order:
//   1. The HOUSE_PRIVATE_KEY env var (hex, 0x-prefixed) — the hosted
//      deployment path (Render): the key exists only in the platform's
//      secret env store, never in the repo or on disk.
//   2. The secrets file outside this repo (local development) —
//      default: ~/workspace/hackathon/zama-ciphermate/.secrets/burner.json,
//      read at server start from the path given by the
//      CIPHER_HOUSE_KEY_FILE env var (or an explicit path argument).
// Local behaviour is unchanged when HOUSE_PRIVATE_KEY is not set.
//
// Rules enforced here and by the bug tests:
//   - the key is never logged, never returned by any endpoint, never
//     written anywhere else;
//   - the secrets file is never copied into backend/ or the repo;
//   - error messages never contain file contents or key material.

import { promises as fs } from "fs";
import * as path from "path";

export const DEFAULT_KEY_FILE = path.join(
  process.env.HOME ?? "",
  "workspace/hackathon/zama-ciphermate/.secrets/burner.json",
);

export function houseKeyFilePath(explicit?: string): string {
  return explicit ?? process.env.CIPHER_HOUSE_KEY_FILE ?? DEFAULT_KEY_FILE;
}

/**
 * Load the house private key: HOUSE_PRIVATE_KEY env var when set
 * (hosted deployment), otherwise the secrets file.
 * Returns the key string to the caller (the chain adapter factory) and
 * NOTHING else. Throws generic errors that contain no key material.
 */
export async function loadHousePrivateKey(explicitPath?: string): Promise<string> {
  const envKey = process.env.HOUSE_PRIVATE_KEY;
  if (envKey) {
    if (!/^0x[0-9a-fA-F]{64}$/.test(envKey)) {
      throw new Error("house key env malformed");
    }
    return envKey;
  }
  const file = houseKeyFilePath(explicitPath);
  let raw: string;
  try {
    raw = await fs.readFile(file, "utf8");
  } catch {
    throw new Error("house key file unreadable");
  }
  let parsed: { privateKey?: string };
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("house key file malformed");
  }
  const key = parsed.privateKey;
  if (!key || !/^0x[0-9a-fA-F]{64}$/.test(key)) {
    throw new Error("house key missing or malformed");
  }
  return key;
}
