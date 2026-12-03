// Fake butler: version | push <dir> <user/game:channel> --userversion <v> [--if-changed] | status <user/game>
import { existsSync } from "node:fs";
import { record } from "./common.mjs";

const argv = process.argv.slice(2);
record("butler", argv);
const [cmd, a, b] = argv;
if (cmd === "version") {
  console.log("v15.24.0, built on Jan 1 2026");
} else if (cmd === "push") {
  if (!existsSync(a)) {
    console.error(`stat ${a}: no such file or directory`);
    process.exit(1);
  }
  const channel = b.split(":")[1];
  if (process.env.FAKE_BUTLER_FAIL_CHANNEL === channel) {
    console.error("network error: connection reset");
    process.exit(1);
  }
  console.log(`> For channel \`${channel}\`: last build is 1, downloading its signature`);
  console.log(`√ Build is now processing, should be up in a bit.`);
} else if (cmd === "status") {
  console.log(`| CHANNEL | UPLOAD | BUILD | VERSION |\n| windows | #1 | √ #2 | 1.0.0 |`);
} else {
  console.error(`unknown command ${cmd}`);
  process.exit(1);
}
