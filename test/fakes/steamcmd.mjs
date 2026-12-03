// Fake steamcmd: +login <user> [password] +run_app_build <vdf> +quit
import { existsSync, readFileSync } from "node:fs";
import { record } from "./common.mjs";

const argv = process.argv.slice(2);
record("steamcmd", argv);
if (argv.length === 1 && argv[0] === "+quit") process.exit(0);

const vdfPath = argv[argv.indexOf("+run_app_build") + 1];
console.log("Steam Console Client (c) Valve Corporation - version 1700000000");
if (process.env.FAKE_STEAM_FAIL === "guard") {
  console.log("Logging in user '" + argv[1] + "' to Steam Public...");
  console.log("This computer has not been authenticated for your account using Steam Guard.");
  console.log("FAILED (Account Logon Denied)");
  process.exit(5);
}
if (!vdfPath || !existsSync(vdfPath)) {
  console.log(`ERROR! Failed to load app build script ${vdfPath}`);
  process.exit(6);
}
const vdf = readFileSync(vdfPath, "utf8");
const appId = /"AppID"\s+"(\d+)"/.exec(vdf)?.[1];
console.log(`Building depot(s) for AppID ${appId}`);
console.log(`Successfully finished AppID ${appId} build (BuildID 12345678).`);
