// Fake XBOX CLI with the commands shipall uses. Packages advance one state per `package list`.
import { readDb, record, writeDb } from "./common.mjs";

const argv = process.argv.slice(2);
record("xbox", argv);
const words = argv.filter((a) => !a.startsWith("-")).slice(0, 2).join(" ");
const out = (o) => console.log(JSON.stringify(o));
const opt = (name) => argv[argv.indexOf(name) + 1];

if (!argv.includes("--no-input")) {
  console.error("fake xbox: shipall must pass --no-input");
  process.exit(9);
}

const db = readDb();
switch (words) {
  case "auth status":
    out({ signedIn: true, username: "dev@example.com" });
    break;
  case "package list": {
    for (const p of db.packages) {
      if (p.processingState === "Uploaded") p.processingState = "Processing";
      else if (p.processingState === "Processing") {
        if (process.env.FAKE_XBOX_REJECT) {
          p.processingState = "ProcessFailed";
          p.validationItems = [{ severity: "Error", message: "Missing MicrosoftGame.config" }];
        } else {
          p.processingState = "Processed";
          p.isAvailableForPlaytest = true;
        }
      }
    }
    writeDb(db);
    out({ packageSetId: "set-1", packages: db.packages });
    break;
  }
  case "playtest create": {
    if (!argv.includes("--confirm")) {
      console.error("✗ Error  Needs confirmation. Pass --confirm.");
      process.exit(1);
    }
    if (process.env.FAKE_XBOX_CREATE_EXIT) {
      console.error("✗ Request failed  outcome unknown");
      process.exit(Number(process.env.FAKE_XBOX_CREATE_EXIT));
    }
    const pt = { id: `pt-${db.playtests.length + 1}`, name: opt("--name"), packageId: opt("--pc-package-id") ?? opt("--console-package-id"), status: "Draft" };
    db.playtests.push(pt);
    writeDb(db);
    out(pt);
    break;
  }
  case "playtest publish": {
    if (!argv.includes("--confirm")) process.exit(1);
    const pt = db.playtests.find((p) => p.id === argv[2]);
    if (!pt) {
      console.error("✗ Error  playtest not found");
      process.exit(1);
    }
    pt.status = "Live";
    writeDb(db);
    out(pt);
    break;
  }
  case "playtest list":
    out(db.playtests);
    break;
  default:
    console.error(`fake xbox: unexpected command ${argv.join(" ")}`);
    process.exit(1);
}
