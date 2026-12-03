// Fake makepkg: upload /d <dir> /msixvc2 /pc /storeid <id> /branch <b> | upload /pd <path> ...
// Adds a package to the fake Partner Center that the fake xbox CLI reads.
import { existsSync } from "node:fs";
import { readDb, record, writeDb } from "./common.mjs";

const argv = process.argv.slice(2);
record("makepkg", argv);
if (argv[0] === "/?") {
  console.log("Microsoft (R) MakePkg");
  process.exit(0);
}
if (argv[0] !== "upload") process.exit(1);
const src = argv[argv.indexOf("/d") + 1] ?? argv[argv.indexOf("/pd") + 1];
if (!existsSync(src)) {
  console.error(`Error: ${src} not found`);
  process.exit(1);
}
const db = readDb();
const id = `pkg-${db.packages.length + 1}`;
db.packages.push({
  id,
  version: "1.0.0.0",
  platform: argv.includes("/pc") || argv.includes("/pd") ? "PC" : "XboxSeriesX",
  processingState: "Uploaded",
  isAvailableForPlaytest: false,
  validationItems: [],
  createdAt: new Date().toISOString(),
});
writeDb(db);
console.log("Upload completed successfully.");
