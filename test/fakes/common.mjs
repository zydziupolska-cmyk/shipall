// Shared by the fake store tools: records every call so tests can check what shipall ran.
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";

export function record(tool, argv) {
  if (process.env.FAKE_LOG) appendFileSync(process.env.FAKE_LOG, JSON.stringify({ tool, argv }) + "\n");
}

export function readDb() {
  const f = process.env.FAKE_XBOX_DB;
  return f && existsSync(f) ? JSON.parse(readFileSync(f, "utf8")) : { packages: [], playtests: [] };
}

export function writeDb(db) {
  writeFileSync(process.env.FAKE_XBOX_DB, JSON.stringify(db, null, 2));
}
