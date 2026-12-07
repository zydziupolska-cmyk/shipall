import { existsSync, readdirSync, statSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { type LoadedConfig, UserError } from "./config.js";
import type { Logger } from "./exec.js";
import { itch } from "./stores/itch.js";
import { bundlePath, play } from "./stores/play.js";
import { steam } from "./stores/steam.js";
import { xbox } from "./stores/xbox.js";
import type { Check, Ctx, Outcome, PlannedStep, Stage, Store, StoreName } from "./types.js";

export const ALL_STORES: Record<StoreName, Store> = { steam, itch, xbox, play };

export function resolveVersion(loaded: LoadedConfig, flag?: string): string {
  const v = flag || process.env.SHIPALL_VERSION || loaded.config.version;
  if (!v) throw new UserError("No release version: pass --release 1.2.0, set SHIPALL_VERSION, or add version: to ship.yml.");
  if (!/^[0-9A-Za-z][0-9A-Za-z._+-]*$/.test(v)) throw new UserError(`'${v}' isn't a usable version.`);
  return v;
}

export function makeCtx(loaded: LoadedConfig, version: string, log: Logger): Ctx {
  return {
    config: loaded.config,
    root: loaded.root,
    version,
    log,
    buildDir(platform) {
      const p = loaded.config.builds[platform as keyof typeof loaded.config.builds];
      if (!p) throw new UserError(`No ${platform} build configured.`);
      return isAbsolute(p) ? p : resolve(loaded.root, p);
    },
  };
}

export function selectStores(ctx: Ctx, only?: string[]): Store[] {
  const configured = (Object.keys(ALL_STORES) as StoreName[]).filter((n) => ctx.config.stores[n]);
  if (!only?.length) return configured.map((n) => ALL_STORES[n]);
  for (const n of only) {
    if (!(n in ALL_STORES)) throw new UserError(`Unknown store '${n}'. Use ${Object.keys(ALL_STORES).join(", ")}.`);
    if (!configured.includes(n as StoreName)) throw new UserError(`${n} isn't configured in ship.yml.`);
  }
  return configured.filter((n) => only.includes(n)).map((n) => ALL_STORES[n]);
}

/** The builds a store uploads. */
function platformsFor(ctx: Ctx, store: StoreName): string[] {
  const s = ctx.config.stores;
  if (store === "steam") return Object.keys(s.steam!.depots);
  if (store === "itch") return s.itch!.channels ? Object.keys(s.itch!.channels) : Object.keys(ctx.config.builds);
  if (store === "xbox") return s.xbox!.build ? [s.xbox!.build] : [];
  return [];
}

function buildProblems(ctx: Ctx, store: StoreName): string[] {
  const problems: string[] = [];
  for (const p of platformsFor(ctx, store)) {
    const dir = ctx.buildDir(p);
    if (!existsSync(dir)) problems.push(`The ${p} build folder ${dir} doesn't exist.`);
    else if (!statSync(dir).isDirectory()) {
      // An Android build can be a single .apk file; every other build is a folder.
      if (!(p === "android" && /\.apk$/i.test(dir))) problems.push(`The ${p} build path ${dir} isn't a folder.`);
    } else if (readdirSync(dir).length === 0) problems.push(`The ${p} build folder ${dir} is empty.`);
    if (p === "web" && existsSync(dir) && statSync(dir).isDirectory() && !existsSync(join(dir, "index.html"))) {
      problems.push(`The web build folder ${dir} has no index.html: itch.io starts the game from it.`);
    }
  }
  const pkg = store === "xbox" ? ctx.config.stores.xbox!.package : undefined;
  if (pkg) {
    const path = isAbsolute(pkg) ? pkg : resolve(ctx.root, pkg);
    if (!existsSync(path)) problems.push(`The Xbox package ${path} doesn't exist.`);
  }
  if (store === "play") {
    const aab = bundlePath(ctx);
    if (!existsSync(aab)) problems.push(`The Android App Bundle ${aab} doesn't exist. Build it first (flutter build appbundle, or Build → Generate Signed Bundle).`);
    else if (!statSync(aab).isFile()) problems.push(`${aab} isn't a file.`);
  }
  return problems;
}

export function plan(ctx: Ctx, stage: Stage, stores: Store[]): PlannedStep[] {
  return stores.flatMap((s) =>
    s.plan(ctx, stage).map((step) => {
      if (step.skip) return step;
      const problems = buildProblems(ctx, s.name);
      return problems.length ? { ...step, problems } : step;
    }),
  );
}

export async function execute(ctx: Ctx, stage: Stage, stores: Store[]): Promise<Outcome[]> {
  const steps = plan(ctx, stage, stores);
  const outcomes: Outcome[] = [];
  for (const store of stores) {
    const step = steps.find((s) => s.store === store.name)!;
    if (step.skip) {
      outcomes.push({ store: store.name, ok: true, summary: `Skipped: ${step.skip}` });
      continue;
    }
    if (step.problems?.length) {
      outcomes.push({ store: store.name, ok: false, summary: step.problems.join(" ") });
      continue;
    }
    ctx.log.step(`${store.name}: ${step.action}`);
    try {
      outcomes.push(await store[stage](ctx));
    } catch (e) {
      outcomes.push({ store: store.name, ok: false, unknown: true, summary: `Crashed: ${(e as Error).message}` });
    }
  }
  return outcomes;
}

export async function doctor(ctx: Ctx, stores: Store[]): Promise<Record<string, Check[]>> {
  const out: Record<string, Check[]> = {};
  for (const s of stores) {
    const checks = await s.doctor(ctx);
    const problems = buildProblems(ctx, s.name);
    out[s.name] = [...checks, ...(problems.length ? problems.map((m) => ({ ok: false, message: m })) : [{ ok: true, message: s.name === "play" ? "app bundle found" : "build folders found" }])];
  }
  return out;
}

export async function status(ctx: Ctx, stores: Store[]): Promise<Record<string, unknown>> {
  const out: Record<string, unknown> = {};
  for (const s of stores) out[s.name] = await s.status(ctx);
  return out;
}

export function exitCode(outcomes: Outcome[]): number {
  if (outcomes.some((o) => o.unknown && !o.ok)) return 3;
  if (outcomes.some((o) => !o.ok)) return 1;
  return 0;
}
