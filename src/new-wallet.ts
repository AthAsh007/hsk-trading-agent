// npm run new-wallet
// Creates a fresh throwaway wallet and writes its private key straight into .env.
// The key is never printed. Only the public address is shown.
import { appendFileSync, chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";

const path = ".env";
const env = existsSync(path) ? readFileSync(path, "utf8") : "";
const existing = env.match(/^PRIVATE_KEY=(0x[0-9a-fA-F]{64})\s*$/m);

if (existing) {
  console.log("PRIVATE_KEY is already set in .env, so nothing was changed.");
  console.log(`Its address: ${privateKeyToAccount(existing[1] as `0x${string}`).address}`);
  process.exit(0);
}

const key = generatePrivateKey();
const line = `PRIVATE_KEY=${key}`;
if (/^PRIVATE_KEY=\s*$/m.test(env)) writeFileSync(path, env.replace(/^PRIVATE_KEY=\s*$/m, line));
else appendFileSync(path, `${env && !env.endsWith("\n") ? "\n" : ""}${line}\n`);
try {
  chmodSync(path, 0o600); // owner-only on Linux; ignored on Windows
} catch {
  // not supported here
}

console.log("New throwaway wallet created. Its private key is in .env (not shown).");
console.log(`Address: ${privateKeyToAccount(key).address}`);
console.log("Fund this address with testnet HSK from https://faucet.hsk.xyz. Never send real funds you can't lose.");
