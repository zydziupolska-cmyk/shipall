import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createVerify, generateKeyPairSync } from "node:crypto";
import { createServer } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const here = dirname(fileURLToPath(import.meta.url));
const cli = join(here, "..", "dist", "cli.js");
const fake = (n) => join(here, "fakes", `${n}.mjs`);

const FULL = (extra = "") => `
game: Nod Arena
version: 1.2.0
builds:
  windows: builds/windows
  linux: builds/linux
stores:
  steam:
    app_id: 1000
    depots:
      windows: 1001
      linux: 1002
    beta_branch: beta
  itch:
    project: dev/nod-arena
    test_project: dev/nod-arena-beta
  xbox:
    store_id: 9N0000000000
    build: windows
    playtest:
      audience_ids: ["1152921504606846976"]
${extra}`;

function project(yaml = FULL(), { builds = true } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "shipall-"));
  writeFileSync(join(dir, "ship.yml"), yaml);
  if (builds) {
    for (const p of ["windows", "linux"]) {
      mkdirSync(join(dir, "builds", p), { recursive: true });
      writeFileSync(join(dir, "builds", p, "game.bin"), "x");
    }
  }
  return dir;
}

let api;
let apiUrl;
let apiCalls = [];

// A fake Google Play: OAuth token endpoint + the edits API, enough for push, promote and status.
const { publicKey, privateKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  publicKeyEncoding: { type: "spki", format: "pem" },
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
});
const SERVICE_ACCOUNT = JSON.stringify({ type: "service_account", client_email: "ship@proj.iam.gserviceaccount.com", private_key: privateKey });
let playDb;
let playFail = {}; // { draftApp, commit: 500 | "drop", token: 401, versionUsed }
function resetPlay() {
  playDb = { nextEdit: 1, nextCode: 41, edits: {}, tracks: {}, commits: 0, uploads: 0 };
  playFail = {};
}
resetPlay();

function play(req, res, raw) {
  const json = (code, body) => {
    res.writeHead(code, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  };
  const err = (code, message) => json(code, { error: { code, message } });
  if (req.url === "/token") {
    const p = new URLSearchParams(raw.toString());
    const [h, c, sig] = (p.get("assertion") || "").split(".");
    const v = createVerify("RSA-SHA256");
    v.update(`${h}.${c}`);
    const claims = JSON.parse(Buffer.from(c, "base64url").toString());
    if (playFail.token || !v.verify(publicKey, Buffer.from(sig, "base64url")) || !claims.scope.includes("androidpublisher")) {
      return json(400, { error: "invalid_grant", error_description: "Invalid JWT Signature." });
    }
    return json(200, { access_token: "play-token", expires_in: 3600 });
  }
  if (req.headers.authorization !== "Bearer play-token") return err(401, "Request is missing required authentication credential.");
  const m = /^\/(upload\/)?androidpublisher\/v3\/applications\/([^/]+)\/edits(?:\/([^/:?]+))?(?::commit)?(?:\/(bundles|tracks)(?:\/([^?]+))?)?/.exec(req.url);
  if (!m) return err(404, "Not found");
  const [, upload, pkg, editId, kind, track] = m;
  if (pkg !== "com.dev.nod") return err(404, "Package not found: " + pkg + ".");
  if (!editId && req.method === "POST") {
    const id = `e${playDb.nextEdit++}`;
    playDb.edits[id] = { tracks: {} };
    return json(200, { id, expiryTimeSeconds: "9999999999" });
  }
  const edit = playDb.edits[editId];
  if (!edit) return err(404, "Edit not found");
  if (req.method === "DELETE") {
    delete playDb.edits[editId];
    return json(204, {});
  }
  if (req.url.includes(":commit")) {
    if (playFail.commit === "drop") return req.socket.destroy();
    if (playFail.commit) return err(playFail.commit, "Internal error");
    Object.assign(playDb.tracks, edit.tracks);
    playDb.commits++;
    delete playDb.edits[editId];
    return json(200, { id: editId });
  }
  if (kind === "bundles" && upload) {
    if (playFail.versionUsed) return err(403, "APK specifies a version code that has already been used.");
    playDb.uploads++;
    return json(200, { versionCode: playDb.nextCode++, sha256: "x" });
  }
  if (kind === "tracks" && req.method === "PUT") {
    const body = JSON.parse(raw.toString());
    if (playFail.draftApp && body.releases.some((r) => r.status !== "draft")) return err(400, "Only releases with status draft may be created on draft app.");
    edit.tracks[decodeURIComponent(track)] = body;
    return json(200, body);
  }
  if (kind === "tracks" && req.method === "GET") return json(200, { kind: "androidpublisher#tracksListResponse", tracks: Object.values(playDb.tracks) });
  return err(400, "Unsupported");
}

before(async () => {
  api = createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const raw = Buffer.concat(chunks);
      const body = raw.toString();
      if (req.url === "/token" || req.url.includes("androidpublisher")) {
        apiCalls.push({ method: req.method, url: req.url, size: raw.length, json: req.headers["content-type"] === "application/json" ? JSON.parse(body) : undefined });
        return play(req, res, raw);
      }
      apiCalls.push({ method: req.method, url: req.url, body: Object.fromEntries(new URLSearchParams(body)) });
      if (req.url.startsWith("/ISteamApps/SetAppBuildLive")) {
        const p = new URLSearchParams(body);
        res.writeHead(p.get("steamid") ? 201 : 200, { "content-type": "application/json" });
        res.end(JSON.stringify({ response: { result: 1 } }));
      } else if (req.url.startsWith("/ISteamApps/GetAppBuilds")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ response: { builds: { 12345678: { BuildID: 12345678, Description: "Nod Arena 1.2.0" } } } }));
      } else {
        res.writeHead(404);
        res.end();
      }
    });
  });
  await new Promise((r) => api.listen(0, "127.0.0.1", r));
  apiUrl = `http://127.0.0.1:${api.address().port}`;
});
after(() => api.close());

function env(cwd) {
  return {
    SHIPALL_STEAMCMD: fake("steamcmd"),
    SHIPALL_BUTLER: fake("butler"),
    SHIPALL_MAKEPKG: fake("makepkg"),
    SHIPALL_XBOX: fake("xbox"),
    SHIPALL_STEAM_API: apiUrl,
    SHIPALL_XBOX_POLL_SECONDS: "0.01",
    FAKE_LOG: join(cwd, "calls.jsonl"),
    FAKE_XBOX_DB: join(cwd, "xbox-db.json"),
    STEAM_USERNAME: "builder",
  };
}

function shipall(cwd, args, env = {}) {
  const fakeLog = join(cwd, "calls.jsonl");
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [cli, ...args], {
      cwd,
      env: {
        ...process.env,
        NO_COLOR: "1",
        SHIPALL_STEAMCMD: fake("steamcmd"),
        SHIPALL_BUTLER: fake("butler"),
        SHIPALL_MAKEPKG: fake("makepkg"),
        SHIPALL_XBOX: fake("xbox"),
        SHIPALL_STEAM_API: apiUrl,
        SHIPALL_PLAY_API: apiUrl,
        SHIPALL_PLAY_TOKEN_URL: `${apiUrl}/token`,
        GOOGLE_PLAY_SERVICE_ACCOUNT: SERVICE_ACCOUNT,
        SHIPALL_XBOX_POLL_SECONDS: "0.01",
        FAKE_LOG: fakeLog,
        FAKE_XBOX_DB: join(cwd, "xbox-db.json"),
        STEAM_USERNAME: "builder",
        STEAM_WEBAPI_KEY: "",
        STEAM_CONFIRM_STEAMID: "",
        STEAM_PASSWORD: "",
        ...env,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (c) => (stdout += c));
    child.stderr.on("data", (c) => (stderr += c));
    child.on("close", (code) => {
      const calls = existsSync(fakeLog) ? readFileSync(fakeLog, "utf8").trim().split("\n").filter(Boolean).map(JSON.parse) : [];
      resolve({ code, stdout, stderr, calls, state: () => JSON.parse(readFileSync(join(cwd, ".shipall", "state.json"), "utf8")) });
    });
  });
}

test("init writes ship.yml once", async () => {
  const dir = mkdtempSync(join(tmpdir(), "shipall-"));
  assert.equal((await shipall(dir, ["init"])).code, 0);
  assert.ok(existsSync(join(dir, "ship.yml")));
  const again = await shipall(dir, ["init"]);
  assert.equal(again.code, 2);
});

test("the sample config is valid", async () => {
  const dir = mkdtempSync(join(tmpdir(), "shipall-"));
  await shipall(dir, ["init"]);
  const r = await shipall(dir, ["plan", "--json"]);
  assert.equal(r.code, 1, "problems because the sample build folders don't exist");
  assert.ok(JSON.parse(r.stdout).some((s) => s.problems));
});

test("config errors are explained", async () => {
  const dir = project(FULL().replace("beta_branch: beta", "beta_branch: default"));
  const r = await shipall(dir, ["plan"]);
  assert.equal(r.code, 2);
  assert.match(r.stderr, /beta_branch can't be the default branch/);
});

test("plan shows every store and changes nothing", async () => {
  const dir = project();
  const r = await shipall(dir, ["plan", "--json"]);
  assert.equal(r.code, 0, r.stderr);
  const steps = JSON.parse(r.stdout);
  assert.deepEqual(steps.map((s) => s.store), ["steam", "itch", "xbox"]);
  assert.match(steps[0].action, /branch 'beta'/);
  assert.equal(r.calls.length, 0);
});

test("plan reports missing builds", async () => {
  const dir = project(FULL(), { builds: false });
  const r = await shipall(dir, ["plan"]);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /doesn't exist/);
});

test("push refuses without --yes when there's no terminal", async () => {
  const dir = project();
  const r = await shipall(dir, ["push"]);
  assert.equal(r.code, 2);
  assert.match(r.stderr, /--yes/);
  assert.equal(r.calls.length, 0);
});

test("push uploads to every test target", async () => {
  const dir = project();
  const r = await shipall(dir, ["push", "--yes", "--json"]);
  assert.equal(r.code, 0, r.stderr);
  const outcomes = JSON.parse(r.stdout);
  assert.ok(outcomes.every((o) => o.ok), JSON.stringify(outcomes));

  // Steam: one app build with both depots, live on beta.
  const vdf = readFileSync(join(dir, ".shipall", "steam", "app_build_1000.vdf"), "utf8");
  assert.match(vdf, /"AppID" "1000"/);
  assert.match(vdf, /"SetLive" "beta"/);
  assert.match(vdf, /"1001"[\s\S]*"LocalPath" "builds\/windows\/\*"/);
  assert.match(vdf, /"1002"[\s\S]*"LocalPath" "builds\/linux\/\*"/);
  const steamCall = r.calls.find((c) => c.tool === "steamcmd" && c.argv.includes("+run_app_build"));
  assert.deepEqual(steamCall.argv.slice(0, 2), ["+login", "builder"]);

  // itch: test page only.
  const pushes = r.calls.filter((c) => c.tool === "butler" && c.argv[0] === "push").map((c) => c.argv[2]);
  assert.deepEqual(pushes, ["dev/nod-arena-beta:windows", "dev/nod-arena-beta:linux"]);
  assert.ok(r.calls.find((c) => c.tool === "butler").argv.includes("1.2.0"));

  // Xbox: upload, wait, create, publish.
  const mk = r.calls.find((c) => c.tool === "makepkg");
  assert.deepEqual(mk.argv.slice(0, 1), ["upload"]);
  for (const f of ["/msixvc2", "/pc", "/storeid", "9N0000000000", "/branch", "Main"]) assert.ok(mk.argv.includes(f), f);
  const create = r.calls.find((c) => c.tool === "xbox" && c.argv[1] === "create");
  assert.ok(create.argv.includes("--pc-package-id") && create.argv.includes("pkg-1"));
  assert.ok(create.argv.includes("--audience-id"));
  assert.ok(create.argv.includes("Nod Arena 1.2.0"));

  const state = r.state().releases["1.2.0"];
  assert.equal(state.steam.buildId, "12345678");
  assert.equal(state.xbox.packageId, "pkg-1");
  assert.equal(state.xbox.playtestId, "pt-1");
  assert.equal(state.xbox.playtestStatus, "Live");
});

test("push again reuses the Xbox package and playtest", async () => {
  const dir = project();
  await shipall(dir, ["push", "--yes", "--only", "xbox"]);
  const r = await shipall(dir, ["push", "--yes", "--only", "xbox"]);
  assert.equal(r.code, 0, r.stderr);
  const makepkgCalls = r.calls.filter((c) => c.tool === "makepkg");
  const creates = r.calls.filter((c) => c.tool === "xbox" && c.argv[1] === "create");
  assert.equal(makepkgCalls.length, 1);
  assert.equal(creates.length, 1);
});

test("--only limits the stores", async () => {
  const dir = project();
  const r = await shipall(dir, ["push", "--yes", "--only", "steam"]);
  assert.equal(r.code, 0);
  assert.ok(r.calls.every((c) => c.tool === "steamcmd"));
  assert.equal((await shipall(dir, ["plan", "--only", "epic"])).code, 2);
});

test("promote without a Web API key tells you what to do", async () => {
  const dir = project();
  await shipall(dir, ["push", "--yes", "--only", "steam"]);
  const r = await shipall(dir, ["promote", "--yes", "--only", "steam", "--json"]);
  assert.equal(r.code, 0);
  const [o] = JSON.parse(r.stdout);
  assert.match(o.next, /set build 12345678 live on the default branch/);
});

test("promote sets Steam live through the Web API and releases itch", async () => {
  const dir = project();
  await shipall(dir, ["push", "--yes"]);
  apiCalls = [];
  const r = await shipall(dir, ["promote", "--yes", "--json"], { STEAM_WEBAPI_KEY: "secret-key", STEAM_CONFIRM_STEAMID: "7656119" });
  assert.equal(r.code, 0, r.stderr);
  const call = apiCalls.find((c) => c.url.startsWith("/ISteamApps/SetAppBuildLive/v2/"));
  assert.equal(call.method, "POST");
  assert.equal(call.body.betakey, "public");
  assert.equal(call.body.buildid, "12345678");
  assert.equal(call.body.steamid, "7656119");
  const outcomes = JSON.parse(r.stdout);
  assert.match(outcomes.find((o) => o.store === "steam").next, /Steam Mobile/);
  const pushes = r.calls.filter((c) => c.tool === "butler" && c.argv[0] === "push").map((c) => c.argv[2]);
  assert.deepEqual(pushes.slice(-2), ["dev/nod-arena:windows", "dev/nod-arena:linux"]);
  assert.match(outcomes.find((o) => o.store === "xbox").summary, /Skipped/);
  assert.ok(!r.stderr.includes("secret-key"), "the key is never printed");
});

test("promote before push is refused per store", async () => {
  const dir = project();
  const r = await shipall(dir, ["plan", "promote", "--only", "steam", "--json"]);
  assert.match(JSON.parse(r.stdout)[0].skip, /run push first/);
});

test("itch without a test page is skipped on push", async () => {
  const dir = project(FULL().replace("    test_project: dev/nod-arena-beta\n", ""));
  const r = await shipall(dir, ["push", "--yes", "--only", "itch", "--json"]);
  assert.equal(r.code, 0);
  assert.equal(r.calls.length, 0);
  assert.match(r.stderr, /no private beta/);
});

test("Steam Guard failure explains the fix and hides the password", async () => {
  const dir = project();
  const r = await shipall(dir, ["push", "--yes", "--only", "steam"], { FAKE_STEAM_FAIL: "guard", STEAM_PASSWORD: "hunter22" });
  assert.equal(r.code, 1);
  assert.match(r.stderr, /Log in once interactively/);
  assert.ok(!r.stderr.includes("hunter22"));
  assert.match(r.stderr, /\+login builder \*\*\*/);
});

test("a failed itch channel reports an unknown outcome", async () => {
  const dir = project();
  const r = await shipall(dir, ["push", "--yes", "--only", "itch"], { FAKE_BUTLER_FAIL_CHANNEL: "linux" });
  assert.equal(r.code, 3);
  assert.match(r.stderr, /butler status/);
});

test("a rejected Xbox package stops before the playtest", async () => {
  const dir = project();
  const r = await shipall(dir, ["push", "--yes", "--only", "xbox"], { FAKE_XBOX_REJECT: "1" });
  assert.equal(r.code, 1);
  assert.match(r.stderr, /Missing MicrosoftGame.config/);
  assert.ok(!r.calls.some((c) => c.tool === "xbox" && c.argv[1] === "create"));
});

test("an unknown playtest outcome exits 3", async () => {
  const dir = project();
  const r = await shipall(dir, ["push", "--yes", "--only", "xbox"], { FAKE_XBOX_CREATE_EXIT: "3" });
  assert.equal(r.code, 3);
  assert.match(r.stderr, /couldn't tell whether the playtest was created/);
});

test("status combines local state and the stores", async () => {
  const dir = project();
  await shipall(dir, ["push", "--yes"]);
  const r = await shipall(dir, ["status", "--json"], { STEAM_WEBAPI_KEY: "k" });
  const s = JSON.parse(r.stdout);
  assert.equal(s.steam.release.buildId, "12345678");
  assert.ok(s.steam.remote.response);
  assert.equal(s.xbox.playtests[0].status, "Live");
  assert.match(s.itch["dev/nod-arena"], /CHANNEL/);
});

test("doctor checks tools and folders", async () => {
  const dir = project();
  const r = await shipall(dir, ["doctor", "--json"]);
  assert.equal(r.code, 0, r.stderr);
  const d = JSON.parse(r.stdout);
  assert.ok(d.steam.every((c) => c.ok));
  assert.ok(d.xbox.some((c) => /signed in/.test(c.message)));
  const missing = await shipall(dir, ["doctor"], { SHIPALL_BUTLER: "/nonexistent/butler" });
  assert.equal(missing.code, 1);
});

test("MCP server: every tool is listed; push and promote are gated by mode", async () => {
  const dir = project();
  const connect = async (mode, args = [cli, "mcp"]) => {
    const t = new StdioClientTransport({
      command: process.execPath,
      args,
      cwd: dir,
      env: { ...process.env, ...env(dir), SHIPALL_MCP_MODE: mode },
      stderr: "ignore",
    });
    const c = new Client({ name: "t", version: "0" });
    await c.connect(t);
    return c;
  };
  const ro = await connect("read-only");
  const names = (await ro.listTools()).tools.map((t) => t.name).sort();
  assert.deepEqual(names, ["shipall_doctor", "shipall_init", "shipall_plan", "shipall_promote", "shipall_push", "shipall_status"]);
  const plan = await ro.callTool({ name: "shipall_plan", arguments: { stage: "push" } });
  const planBody = JSON.parse(plan.content[0].text);
  assert.equal(planBody.steps.length, 3);
  assert.equal(planBody.allowedInThisMode, false);
  const push = await ro.callTool({ name: "shipall_push", arguments: { approved_plan: "push 1.2.0 to testers" } });
  assert.equal(push.isError, true);
  assert.match(JSON.parse(push.content[0].text).message, /SHIPALL_MCP_MODE=push/);
  assert.ok(!existsSync(join(dir, ".shipall", "state.json")), "nothing ran");
  const init = await ro.callTool({ name: "shipall_init", arguments: {} });
  assert.equal(init.isError, true, "ship.yml exists, so init refuses");
  await ro.close();

  const pushMode = await connect("push");
  const ok = await pushMode.callTool({ name: "shipall_push", arguments: { approved_plan: "push 1.2.0 to testers", only: ["steam"] } });
  assert.equal(ok.isError, false, ok.content[0].text);
  const promote = await pushMode.callTool({ name: "shipall_promote", arguments: { approved_plan: "release 1.2.0", only: ["steam"] } });
  assert.match(JSON.parse(promote.content[0].text).message, /SHIPALL_MCP_MODE=release/);
  await pushMode.close();

  const rel = await connect("release", [join(here, "..", "dist", "mcp-bin.js")]);
  const tools = (await rel.listTools()).tools;
  assert.equal(tools.find((t) => t.name === "shipall_promote").annotations.destructiveHint, true);
  await rel.close();
});

test("MCP init writes ship.yml in an empty folder", async () => {
  const dir = mkdtempSync(join(tmpdir(), "shipall-"));
  const t = new StdioClientTransport({ command: process.execPath, args: [cli, "mcp"], cwd: dir, env: { ...process.env }, stderr: "ignore" });
  const c = new Client({ name: "t", version: "0" });
  await c.connect(t);
  const r = await c.callTool({ name: "shipall_init", arguments: {} });
  assert.equal(r.isError, false);
  assert.ok(existsSync(join(dir, "ship.yml")));
  await c.close();
});

const WEB = `
game: Phase
version: 1.0.0
builds:
  web: build/web
  android: build/phase.apk
stores:
  itch:
    project: dev/phase
`;

function webProject({ index = true } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "shipall-"));
  writeFileSync(join(dir, "ship.yml"), WEB);
  mkdirSync(join(dir, "build", "web"), { recursive: true });
  writeFileSync(join(dir, "build", "web", index ? "index.html" : "main.dart.js"), "x");
  writeFileSync(join(dir, "build", "phase.apk"), "apk");
  return dir;
}

test("itch: web folder and an .apk file go to web and android channels", async () => {
  const dir = webProject();
  const r = await shipall(dir, ["promote", "--yes", "--json"]);
  assert.equal(r.code, 0, r.stderr);
  const pushes = r.calls.filter((c) => c.tool === "butler" && c.argv[0] === "push").map((c) => c.argv[2]);
  assert.deepEqual(pushes, ["dev/phase:web", "dev/phase:android"]);
  assert.ok(r.calls.find((c) => c.argv[2] === "dev/phase:android").argv[1].endsWith("phase.apk"));
  const [o] = JSON.parse(r.stdout);
  assert.match(o.next, /Kind of project" to HTML/);
});

test("itch: a web build needs index.html", async () => {
  const dir = webProject({ index: false });
  const r = await shipall(dir, ["plan", "promote", "--json"]);
  assert.equal(r.code, 1);
  assert.match(JSON.stringify(JSON.parse(r.stdout)), /no index\.html/);
});

test("steam depots refuse web and android builds", async () => {
  const dir = project(FULL().replace("      linux: 1002", "      web: 1002"));
  const r = await shipall(dir, ["plan"]);
  assert.equal(r.code, 2);
  assert.match(r.stderr, /Steam depots take windows, linux or macos/);
});

test("itch: an unverified email is explained, and it's not an unknown outcome", async () => {
  const dir = webProject();
  const r = await shipall(dir, ["promote", "--yes", "--json"], { FAKE_BUTLER_FAIL: "email" });
  assert.equal(r.code, 1, "refused before upload: a plain failure, not exit 3");
  const [o] = JSON.parse(r.stdout);
  assert.equal(o.ok, false);
  assert.notEqual(o.unknown, true);
  assert.match(o.summary, /verify your account's email/);
  assert.match(o.summary, /Nothing was uploaded/);
  assert.match(o.next, /Settings → Email addresses/);
});

test("itch: setup hints show on the first release to a page only", async () => {
  const dir = webProject();
  const first = await shipall(dir, ["promote", "--yes", "--json"]);
  assert.match(JSON.parse(first.stdout)[0].next, /Kind of project" to HTML/);
  const second = await shipall(dir, ["promote", "--yes", "--json", "--release", "1.0.1"]);
  assert.equal(second.code, 0, second.stderr);
  assert.equal(JSON.parse(second.stdout)[0].next, undefined);
});

const PLAY = (extra = "") => `
game: Nod Arena
version: 1.2.0
stores:
  play:
    package: com.dev.nod
    bundle: build/app-release.aab
${extra}`;

function playProject(extra = "") {
  const dir = mkdtempSync(join(tmpdir(), "shipall-"));
  writeFileSync(join(dir, "ship.yml"), PLAY(extra));
  mkdirSync(join(dir, "build"));
  writeFileSync(join(dir, "build", "app-release.aab"), "PK-fake-bundle");
  return dir;
}

test("play: push uploads the bundle and releases it on the internal track", async () => {
  resetPlay();
  apiCalls = [];
  const dir = playProject();
  const r = await shipall(dir, ["push", "--yes", "--json"]);
  assert.equal(r.code, 0, r.stderr);
  const [o] = JSON.parse(r.stdout);
  assert.match(o.summary, /Version code 41 is on the 'internal' track/);
  const upload = apiCalls.find((c) => c.url.startsWith("/upload/androidpublisher/v3/applications/com.dev.nod/edits/e1/bundles"));
  assert.ok(upload.url.includes("uploadType=media"));
  assert.equal(upload.size, "PK-fake-bundle".length);
  assert.deepEqual(playDb.tracks.internal.releases[0], { name: "1.2.0", versionCodes: ["41"], status: "completed" });
  assert.equal(playDb.commits, 1);
  assert.equal(r.state().releases["1.2.0"].play.versionCode, 41);
  assert.ok(!r.stderr.includes("PRIVATE KEY"), "the key is never printed");

  const again = await shipall(dir, ["push", "--yes", "--json"]);
  assert.equal(again.code, 0);
  assert.match(JSON.parse(again.stdout)[0].summary, /already on the 'internal' track; nothing uploaded/);
  assert.equal(playDb.uploads, 1);
});

test("play: promote releases the same version code, as a staged rollout with notes", async () => {
  resetPlay();
  const dir = playProject(`    rollout: 0.2
    release_notes: { en-US: "Faster menus in {version}." }`);
  await shipall(dir, ["push", "--yes"]);
  const plan = await shipall(dir, ["plan", "promote", "--json"]);
  assert.match(JSON.parse(plan.stdout)[0].action, /version code 41 on the 'production' track to 20% of users/);
  const r = await shipall(dir, ["promote", "--yes", "--json"]);
  assert.equal(r.code, 0, r.stderr);
  const rel = playDb.tracks.production.releases[0];
  assert.deepEqual(rel.versionCodes, ["41"]);
  assert.equal(rel.status, "inProgress");
  assert.equal(rel.userFraction, 0.2);
  assert.deepEqual(rel.releaseNotes, [{ language: "en-US", text: "Faster menus in 1.2.0." }]);
  assert.equal(playDb.uploads, 1, "promote doesn't upload again");
  assert.match(JSON.parse(r.stdout)[0].next, /reviews the release/);
});

test("play: a draft app is explained, and nothing is committed", async () => {
  resetPlay();
  playFail.draftApp = true;
  const dir = playProject();
  const r = await shipall(dir, ["push", "--yes", "--json"]);
  assert.equal(r.code, 1, "refused before commit: not an unknown outcome");
  const [o] = JSON.parse(r.stdout);
  assert.match(o.summary, /Nothing changed on Google Play/);
  assert.match(o.next, /draft: true/);
  assert.equal(playDb.commits, 0);
  assert.deepEqual(Object.keys(playDb.edits), [], "the edit was discarded");

  const fixed = playProject("    draft: true");
  const ok = await shipall(fixed, ["push", "--yes", "--json"]);
  assert.equal(ok.code, 0, ok.stderr);
  assert.equal(playDb.tracks.internal.releases[0].status, "draft");
  assert.match(JSON.parse(ok.stdout)[0].next, /start the rollout/);
});

test("play: a reused version code and an unknown package say what to do", async () => {
  resetPlay();
  playFail.versionUsed = true;
  const dir = playProject();
  const r = await shipall(dir, ["push", "--yes", "--json"]);
  assert.match(JSON.parse(r.stdout)[0].next, /pubspec\.yaml/);
  resetPlay();
  const other = playProject();
  writeFileSync(join(other, "ship.yml"), PLAY().replace("com.dev.nod", "com.dev.other"));
  const r2 = await shipall(other, ["push", "--yes", "--json"]);
  assert.match(JSON.parse(r2.stdout)[0].next, /first build has to be uploaded there by hand/);
});

test("play: a commit without an answer is an unknown outcome", async () => {
  resetPlay();
  playFail.commit = "drop";
  const dir = playProject();
  const r = await shipall(dir, ["push", "--yes", "--json"]);
  assert.equal(r.code, 3);
  assert.match(JSON.parse(r.stdout)[0].summary, /Check Play Console before retrying/);
});

test("play: config, doctor and status", async () => {
  resetPlay();
  const bad = playProject();
  writeFileSync(join(bad, "ship.yml"), PLAY().replace("app-release.aab", "app-release.apk"));
  const r = await shipall(bad, ["plan"]);
  assert.equal(r.code, 2);
  assert.match(r.stderr, /Android App Bundle/);

  const dir = playProject();
  const d = await shipall(dir, ["doctor", "--json"]);
  assert.equal(d.code, 0, d.stderr);
  assert.ok(JSON.parse(d.stdout).play.some((c) => /can sign in/.test(c.message)));
  const noKey = await shipall(dir, ["doctor"], { GOOGLE_PLAY_SERVICE_ACCOUNT: "" });
  assert.equal(noKey.code, 1);
  assert.match(noKey.stderr, /GOOGLE_PLAY_SERVICE_ACCOUNT isn't set/);
  playFail.token = true;
  const revoked = await shipall(dir, ["doctor"]);
  assert.match(revoked.stderr, /service account key/);
  playFail.token = false;

  const keyFile = join(dir, "key.json");
  writeFileSync(keyFile, SERVICE_ACCOUNT);
  await shipall(dir, ["push", "--yes"], { GOOGLE_PLAY_SERVICE_ACCOUNT: "key.json" });
  const s = await shipall(dir, ["status", "--json"]);
  const st = JSON.parse(s.stdout).play;
  assert.equal(st.release.versionCode, 41);
  assert.equal(st.tracks[0].track, "internal");

  rmMissing: {
    const gone = playProject();
    rmSync(join(gone, "build", "app-release.aab"));
    const p = await shipall(gone, ["plan", "--json"]);
    assert.equal(p.code, 1);
    assert.match(p.stdout, /flutter build appbundle/);
  }
});
