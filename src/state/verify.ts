// npm run verify-journal [path]  -> checks the hash chain of the trade journal.
import { join } from "node:path";
import { Journal } from "./journal";

const path = process.argv[2] ?? join(process.env.DATA_DIR ?? "./data", "journal.jsonl");
const r = Journal.verifyFile(path);
if (r.ok) {
  console.log(`OK: ${r.entries.length} entries, chain intact. Head ${r.entries.at(-1)?.hash ?? "(empty)"}`);
} else {
  console.error(`BROKEN at line ${r.line}: ${r.reason}`);
  process.exit(1);
}
