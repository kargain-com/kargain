/**
 * Clear the binding-table replacement record before `pnpm test:svm`.
 * The comparison runs after the suite, against the files the harness writes.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const dir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../svm/target");
if (fs.existsSync(dir)) {
  for (const name of fs.readdirSync(dir)) {
    if (name.startsWith("binding-record") && name.endsWith(".jsonl")) {
      fs.unlinkSync(path.join(dir, name));
    }
  }
}
