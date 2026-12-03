import { isAbsolute, resolve } from "node:path";
import type { XboxConfig } from "../config.js";
import { run, sleep, tools } from "../exec.js";
import { readState, updateRelease } from "../state.js";
import type { Check, Ctx, Outcome, Store } from "../types.js";

interface XboxPackage {
  id: string;
  version?: string;
  platform?: string;
  processingState?: string;
  isAvailableForPlaytest?: boolean;
  validationItems?: Array<{ severity?: string; message?: string; code?: string }>;
  createdAt?: string;
}

function cfg(ctx: Ctx): XboxConfig {
  return ctx.config.stores.xbox!;
}

const XBOX_FLAGS = ["--no-input", "--output", "json-compact"];

async function xboxJson(ctx: Ctx, args: string[]): Promise<{ code: number; data?: any; stderr: string }> {
  const r = await run(tools.xbox(), [...args, ...XBOX_FLAGS], ctx.log, { quiet: true });
  let data: unknown;
  try {
    data = r.stdout.trim() ? JSON.parse(r.stdout) : undefined;
  } catch {
    data = undefined;
  }
  return { code: r.code, data, stderr: r.stderr.trim() };
}

function errors(p: XboxPackage): string[] {
  return (p.validationItems ?? []).filter((v) => v.severity === "Error").map((v) => v.message || v.code || "validation error");
}

function playtestName(ctx: Ctx): string {
  return cfg(ctx).playtest.name.replace(/\{game\}/g, ctx.config.game).replace(/\{version\}/g, ctx.version);
}

function packagePath(ctx: Ctx): string | undefined {
  const p = cfg(ctx).package;
  return p ? (isAbsolute(p) ? p : resolve(ctx.root, p)) : undefined;
}

/** Waits for the package uploaded after `since` to be ready for a playtest. */
async function waitForPackage(ctx: Ctx, since: number): Promise<{ pkg?: XboxPackage; error?: string }> {
  const x = cfg(ctx);
  const pollMs = (Number(process.env.SHIPALL_XBOX_POLL_SECONDS) || 30) * 1000;
  const deadline = Date.now() + x.wait_minutes * 60_000;
  let announced = "";
  while (Date.now() < deadline) {
    const r = await xboxJson(ctx, ["package", "list", "--store-id", x.store_id]);
    if (r.code !== 0) return { error: `xbox package list failed: ${r.stderr}` };
    const packages: XboxPackage[] = r.data?.packages ?? [];
    // makepkg prints no package ID, so take the newest package created since the upload started.
    const fresh = packages
      .filter((p) => p.createdAt && Date.parse(p.createdAt) >= since - 5 * 60_000)
      .filter((p) => !x.build || (p.platform ?? "PC").toUpperCase() === "PC")
      .sort((a, b) => Date.parse(b.createdAt!) - Date.parse(a.createdAt!))[0];
    if (fresh) {
      if (announced !== fresh.processingState) {
        ctx.log.info(`  package ${fresh.id}: ${fresh.processingState}`);
        announced = fresh.processingState ?? "";
      }
      updateRelease(ctx.root, ctx.version, (rel) => {
        rel.xbox = { ...rel.xbox, packageId: fresh.id };
      });
      if (fresh.processingState === "ProcessFailed" || errors(fresh).length) {
        return { error: `Partner Center rejected package ${fresh.id}: ${errors(fresh).join("; ") || "ProcessFailed"}. See \`xbox package get ${fresh.id} --store-id ${x.store_id} --output json\`.` };
      }
      if (fresh.processingState === "Processed" && fresh.isAvailableForPlaytest) return { pkg: fresh };
    }
    await sleep(pollMs);
  }
  return { error: `The package wasn't ready within ${x.wait_minutes} minutes. Run push again later: it continues from the uploaded package.` };
}

export const xbox: Store = {
  name: "xbox",

  async doctor(ctx) {
    const checks: Check[] = [];
    const m = await run(tools.makepkg(), ["/?"], ctx.log, { quiet: true });
    checks.push(m.code === 127 ? { ok: false, message: "makepkg not found: install the Xbox GDK (October 2026 or later), Windows only" } : { ok: true, message: "makepkg found" });
    const a = await xboxJson(ctx, ["auth", "status"]);
    if (a.code === 127) checks.push({ ok: false, message: "xbox CLI not found: winget install XBOX.cli" });
    else if (a.data?.signedIn) checks.push({ ok: true, message: `xbox CLI signed in as ${a.data.username ?? "?"}` });
    else checks.push({ ok: false, message: "xbox CLI isn't signed in: run `xbox auth login`" });
    return checks;
  },

  plan(ctx, stage) {
    const x = cfg(ctx);
    if (stage === "promote") {
      return [
        {
          store: "xbox",
          stage,
          action: "Release on Xbox",
          skip: "Xbox releases go through certification in Partner Center; shipall stops at the playtest.",
        },
      ];
    }
    const done = readState(ctx.root).releases[ctx.version]?.xbox;
    const source = x.build ? `the ${x.build} build as an MSIXVC2 PC package` : `package ${x.package}`;
    const steps = [
      done?.packageId ? `reuse package ${done.packageId}` : `upload ${source} with makepkg to ${x.store_id}/${x.branch}`,
      "wait for Partner Center to process it",
      done?.playtestId ? `reuse playtest ${done.playtestId}` : `create playtest "${playtestName(ctx)}" for ${x.playtest.duration}`,
    ];
    if (x.playtest.publish) steps.push("publish it to its audience");
    return [{ store: "xbox", stage, action: steps.join(", then ") }];
  },

  async push(ctx): Promise<Outcome> {
    const x = cfg(ctx);
    let state = readState(ctx.root).releases[ctx.version]?.xbox;
    const since = state?.uploadedAt ? Date.parse(state.uploadedAt) : Date.now();

    if (!state?.packageId) {
      const args = x.build
        ? ["upload", "/d", ctx.buildDir(x.build), "/msixvc2", "/pc"]
        : ["upload", "/pd", packagePath(ctx)!];
      args.push("/storeid", x.store_id, "/branch", x.branch);
      if (x.auth === "environment") args.push("/auth", "Environment");
      const uploadedAt = new Date().toISOString();
      const r = await run(tools.makepkg(), args, ctx.log);
      if (r.code !== 0) {
        return { store: "xbox", ok: false, unknown: true, summary: `makepkg upload failed (exit ${r.code}). Check the game's packages with \`xbox package list --store-id ${x.store_id}\` before retrying.` };
      }
      updateRelease(ctx.root, ctx.version, (rel) => {
        rel.xbox = { ...rel.xbox, uploadedAt };
      });
    }

    ctx.log.info("  waiting for Partner Center to process the package…");
    const waited = await waitForPackage(ctx, since);
    if (!waited.pkg) return { store: "xbox", ok: false, summary: waited.error! };
    const pkg = waited.pkg;

    state = readState(ctx.root).releases[ctx.version]?.xbox;
    let playtestId = state?.playtestId;
    if (!playtestId) {
      const flag = (pkg.platform ?? "PC").toUpperCase() === "PC" ? "--pc-package-id" : "--console-package-id";
      const today = new Date().toISOString().slice(0, 10);
      const args = ["playtest", "create", "--store-id", x.store_id, "--name", playtestName(ctx), "--start", today, "--duration", x.playtest.duration, flag, pkg.id];
      for (const a of x.playtest.audience_ids) args.push("--audience-id", a);
      args.push("--confirm");
      ctx.log.tool(`$ xbox ${args.join(" ")}`);
      const r = await xboxJson(ctx, args);
      if (r.code === 3) {
        return { store: "xbox", ok: false, unknown: true, summary: `The XBOX CLI couldn't tell whether the playtest was created. Check \`xbox playtest list --store-id ${x.store_id}\` before retrying.` };
      }
      playtestId = r.data?.id ?? r.data?.playtestId ?? r.data?.playtest?.id;
      if (r.code !== 0 || !playtestId) return { store: "xbox", ok: false, summary: `xbox playtest create failed: ${r.stderr || "no playtest ID in the output"}` };
      updateRelease(ctx.root, ctx.version, (rel) => {
        rel.xbox = { ...rel.xbox, playtestId, playtestStatus: "Draft" };
      });
    }

    if (!x.playtest.publish) {
      return { store: "xbox", ok: true, summary: `Package ${pkg.id} is in playtest ${playtestId} (not published).`, next: `Publish it with \`xbox playtest publish ${playtestId} --store-id ${x.store_id}\`.` };
    }
    const args = ["playtest", "publish", playtestId, "--store-id", x.store_id, "--confirm"];
    ctx.log.tool(`$ xbox ${args.join(" ")}`);
    const p = await xboxJson(ctx, args);
    if (p.code !== 0) {
      return {
        store: "xbox",
        ok: false,
        unknown: p.code === 3 || p.code === 4,
        summary: `Playtest ${playtestId} was created but not published: ${p.stderr || `exit ${p.code}`}`,
        next: x.playtest.audience_ids.length ? undefined : "A playtest needs an audience: set stores.xbox.playtest.audience_ids.",
      };
    }
    const status = p.data?.status ?? "Live";
    updateRelease(ctx.root, ctx.version, (rel) => {
      rel.xbox = { ...rel.xbox, playtestStatus: status };
    });
    return { store: "xbox", ok: true, summary: `Playtest ${playtestId} is ${status} with package ${pkg.id}.`, next: "Share the playtest link from Partner Center: the CLI can't show it yet." };
  },

  async promote() {
    return { store: "xbox", ok: true, summary: "Skipped: Xbox releases go through certification in Partner Center." };
  },

  async status(ctx) {
    const x = cfg(ctx);
    const pk = await xboxJson(ctx, ["package", "list", "--store-id", x.store_id]);
    const pt = await xboxJson(ctx, ["playtest", "list", "--store-id", x.store_id]);
    return {
      release: readState(ctx.root).releases[ctx.version]?.xbox ?? null,
      packages: pk.code === 0 ? (pk.data?.packages ?? pk.data) : `xbox package list failed: ${pk.stderr}`,
      playtests: pt.code === 0 ? pt.data : `xbox playtest list failed: ${pt.stderr}`,
    };
  },
};
