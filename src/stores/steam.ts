import { mkdirSync, writeFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import type { SteamConfig } from "../config.js";
import { run, tools } from "../exec.js";
import { readState, stateDir, updateRelease } from "../state.js";
import type { Check, Ctx, Outcome, PlannedStep, Store } from "../types.js";

const API = () => process.env.SHIPALL_STEAM_API || "https://partner.steam-api.com";

function q(s: string | number): string {
  return `"${String(s).replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

/** The app build script steamcmd's run_app_build reads, with every depot inline. */
export function appBuildVdf(ctx: Ctx, s: SteamConfig, outputDir: string): string {
  const depots = Object.entries(s.depots)
    .map(([platform, depotId]) => {
      // LocalPath is relative to ContentRoot; steamcmd accepts forward slashes on every OS.
      const local = relative(ctx.root, ctx.buildDir(platform)).split(sep).join("/") + "/*";
      return [
        `\t\t${q(depotId!)}`,
        `\t\t{`,
        `\t\t\t"FileMapping"`,
        `\t\t\t{`,
        `\t\t\t\t"LocalPath" ${q(local)}`,
        `\t\t\t\t"DepotPath" "."`,
        `\t\t\t\t"Recursive" "1"`,
        `\t\t\t}`,
        `\t\t}`,
      ].join("\n");
    })
    .join("\n");
  return [
    `"AppBuild"`,
    `{`,
    `\t"AppID" ${q(s.app_id)}`,
    `\t"Desc" ${q(`${ctx.config.game} ${ctx.version} (shipall)`)}`,
    `\t"ContentRoot" ${q(ctx.root)}`,
    `\t"BuildOutput" ${q(outputDir)}`,
    `\t"SetLive" ${q(s.beta_branch)}`,
    `\t"Depots"`,
    `\t{`,
    depots,
    `\t}`,
    `}`,
    ``,
  ].join("\n");
}

function cfg(ctx: Ctx): SteamConfig {
  return ctx.config.stores.steam!;
}

export const steam: Store = {
  name: "steam",

  async doctor(ctx) {
    const s = cfg(ctx);
    const checks: Check[] = [];
    const r = await run(tools.steamcmd(), ["+quit"], ctx.log, { quiet: true });
    checks.push(r.code === 127 ? { ok: false, message: `steamcmd not found (${r.stderr})` } : { ok: true, message: "steamcmd found" });
    checks.push(
      process.env[s.username_env]
        ? { ok: true, message: `${s.username_env} is set` }
        : { ok: false, message: `${s.username_env} isn't set: the Steam build account to log in with` },
    );
    checks.push(
      process.env[s.webapi_key_env]
        ? { ok: true, message: `${s.webapi_key_env} is set (promote and status can use the Web API)` }
        : { ok: true, message: `${s.webapi_key_env} isn't set: promote will tell you to set the build live in Steamworks yourself` },
    );
    return checks;
  },

  plan(ctx, stage) {
    const s = cfg(ctx);
    if (stage === "push") {
      const depots = Object.entries(s.depots).map(([p, d]) => `${p}→${d}`).join(", ");
      return [{ store: "steam", stage, action: `Upload depots ${depots} of app ${s.app_id} and set the build live on branch '${s.beta_branch}'` }];
    }
    const pushed = readState(ctx.root).releases[ctx.version]?.steam;
    if (!pushed) {
      return [{ store: "steam", stage, action: "Set the build live on the default branch", skip: `No Steam build of ${ctx.version} yet: run push first.` }];
    }
    const how = process.env[s.webapi_key_env] ? "through the Web API" : "manually in Steamworks (no Web API key)";
    return [{ store: "steam", stage, action: `Set build ${pushed.buildId} live on the default branch ${how}` }];
  },

  async push(ctx) {
    const s = cfg(ctx);
    const user = process.env[s.username_env];
    if (!user) return { store: "steam", ok: false, summary: `${s.username_env} isn't set.` };
    const dir = join(stateDir(ctx.root), "steam");
    const output = join(dir, "output");
    mkdirSync(output, { recursive: true });
    const vdf = join(dir, `app_build_${s.app_id}.vdf`);
    writeFileSync(vdf, appBuildVdf(ctx, s, output));

    const password = process.env[s.password_env];
    const login = password ? ["+login", user, password] : ["+login", user];
    const r = await run(tools.steamcmd(), [...login, "+run_app_build", vdf, "+quit"], ctx.log, { secrets: password ? [password] : [] });
    const text = r.stdout + r.stderr;
    const buildId = /BuildID\s+(\d+)/i.exec(text)?.[1];

    if (r.code !== 0 || !buildId || /\bERROR\b|FAILED/i.test(text)) {
      const hint = /Steam Guard|two-factor|Login Failure/i.test(text)
        ? " Log in once interactively (steamcmd +login <user>) so the credentials are cached, then retry."
        : "";
      return {
        store: "steam",
        ok: false,
        unknown: Boolean(buildId),
        summary: `steamcmd failed (exit ${r.code}).${hint}`,
      };
    }
    updateRelease(ctx.root, ctx.version, (rel) => {
      rel.steam = { buildId, branch: s.beta_branch, pushedAt: new Date().toISOString() };
    });
    return { store: "steam", ok: true, summary: `Build ${buildId} is live on branch '${s.beta_branch}'.` };
  },

  async promote(ctx) {
    const s = cfg(ctx);
    const pushed = readState(ctx.root).releases[ctx.version]?.steam;
    if (!pushed) return { store: "steam", ok: false, summary: `No Steam build of ${ctx.version}: run push first.` };
    const key = process.env[s.webapi_key_env];
    const manual = `In Steamworks: App Admin → SteamPipe → Builds, set build ${pushed.buildId} live on the default branch.`;
    if (!key) {
      return { store: "steam", ok: true, summary: "Not changed: no Web API key.", next: manual };
    }
    const body = new URLSearchParams({
      key,
      appid: String(s.app_id),
      buildid: pushed.buildId,
      betakey: "public",
      description: `${ctx.config.game} ${ctx.version}`,
    });
    const steamid = process.env[s.confirm_steamid_env];
    if (steamid) body.set("steamid", steamid);
    ctx.log.tool(`$ POST ${API()}/ISteamApps/SetAppBuildLive/v2/ appid=${s.app_id} buildid=${pushed.buildId} betakey=public`);
    let res: Response;
    try {
      res = await fetch(`${API()}/ISteamApps/SetAppBuildLive/v2/`, { method: "POST", body });
    } catch (e) {
      return { store: "steam", ok: false, unknown: true, summary: `Request failed: ${(e as Error).message}. Check the build in Steamworks before retrying.` };
    }
    const text = await res.text();
    const stamp = new Date().toISOString();
    if (res.status === 201) {
      updateRelease(ctx.root, ctx.version, (r) => {
        r.steam!.promoteStatus = "awaiting-confirmation";
      });
      return {
        store: "steam",
        ok: true,
        summary: `Requested build ${pushed.buildId} on the default branch.`,
        next: "Confirm the change in the Steam Mobile app of the account in " + s.confirm_steamid_env + ".",
      };
    }
    if (res.ok) {
      updateRelease(ctx.root, ctx.version, (r) => {
        r.steam!.promotedAt = stamp;
        r.steam!.promoteStatus = "live";
      });
      return { store: "steam", ok: true, summary: `Build ${pushed.buildId} is live on the default branch.` };
    }
    const needsSteamId = res.status === 400 && !steamid ? ` A released app needs ${s.confirm_steamid_env}.` : "";
    return {
      store: "steam",
      ok: false,
      unknown: res.status >= 500,
      summary: `Steam answered HTTP ${res.status}: ${text.slice(0, 300)}.${needsSteamId}`,
      next: manual,
    };
  },

  async status(ctx) {
    const s = cfg(ctx);
    const local = readState(ctx.root).releases[ctx.version]?.steam ?? null;
    const key = process.env[s.webapi_key_env];
    if (!key) return { release: local, remote: `Set ${s.webapi_key_env} to read builds from Steam.` };
    try {
      const url = `${API()}/ISteamApps/GetAppBuilds/v1/?key=${encodeURIComponent(key)}&appid=${s.app_id}&count=5`;
      const res = await fetch(url);
      return { release: local, remote: res.ok ? await res.json() : `HTTP ${res.status}` };
    } catch (e) {
      return { release: local, remote: `Request failed: ${(e as Error).message}` };
    }
  },
};
