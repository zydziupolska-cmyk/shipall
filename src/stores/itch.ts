import type { ItchConfig } from "../config.js";
import { run, tools } from "../exec.js";
import { readState, updateRelease } from "../state.js";
import type { Check, Ctx, Outcome, Stage, Store } from "../types.js";

function cfg(ctx: Ctx): ItchConfig {
  return ctx.config.stores.itch!;
}

/** Channel per platform: configured ones, else every build under its platform name. */
function channels(ctx: Ctx): Array<[platform: string, channel: string]> {
  const c = cfg(ctx).channels;
  if (c) return Object.entries(c) as Array<[string, string]>;
  return Object.keys(ctx.config.builds).map((p) => [p, p]);
}

function target(ctx: Ctx, stage: Stage): string | undefined {
  return stage === "push" ? cfg(ctx).test_project : cfg(ctx).project;
}

async function pushTo(ctx: Ctx, project: string): Promise<{ ok: boolean; failed?: string; done: string[] }> {
  const done: string[] = [];
  for (const [platform, channel] of channels(ctx)) {
    const r = await run(
      tools.butler(),
      ["push", ctx.buildDir(platform), `${project}:${channel}`, "--userversion", ctx.version, "--if-changed"],
      ctx.log,
    );
    if (r.code !== 0) return { ok: false, failed: channel, done };
    done.push(channel);
  }
  return { ok: true, done };
}

export const itch: Store = {
  name: "itch",

  async doctor() {
    const checks: Check[] = [];
    const r = await run(tools.butler(), ["version"], { info() {}, step() {}, warn() {}, tool() {} }, { quiet: true });
    checks.push(r.code === 0 ? { ok: true, message: `butler found (${(r.stdout || r.stderr).trim().split("\n")[0]})` } : { ok: false, message: `butler not found or not working (${r.stderr.trim()})` });
    checks.push(
      process.env.BUTLER_API_KEY
        ? { ok: true, message: "BUTLER_API_KEY is set" }
        : { ok: true, message: "BUTLER_API_KEY isn't set: butler will use its saved login (butler login), which won't exist in CI" },
    );
    return checks;
  },

  plan(ctx, stage) {
    const project = target(ctx, stage);
    const list = channels(ctx).map(([, ch]) => ch).join(", ");
    if (!project) {
      return [
        {
          store: "itch",
          stage,
          action: `Push channels ${list}`,
          skip: "itch.io has no private beta branch. Set stores.itch.test_project to a restricted page to test there; otherwise the build goes to itch on promote.",
        },
      ];
    }
    const what = stage === "push" ? "test page" : "public page";
    return [{ store: "itch", stage, action: `Push channels ${list} to ${project} (${what}) as version ${ctx.version}` }];
  },

  async push(ctx) {
    const project = cfg(ctx).test_project;
    if (!project) return { store: "itch", ok: true, summary: "Skipped: no test_project; the build goes to itch on promote." };
    const r = await pushTo(ctx, project);
    if (r.done.length) {
      updateRelease(ctx.root, ctx.version, (rel) => {
        rel.itch = { ...rel.itch, test: { project, channels: r.done, pushedAt: new Date().toISOString() } };
      });
    }
    return r.ok
      ? { store: "itch", ok: true, summary: `Pushed ${r.done.join(", ")} to ${project}.` }
      : { store: "itch", ok: false, unknown: true, summary: `butler failed on channel ${r.failed}. Check with \`butler status ${project}\` before retrying.` };
  },

  async promote(ctx) {
    const project = cfg(ctx).project;
    const r = await pushTo(ctx, project);
    if (r.done.length) {
      updateRelease(ctx.root, ctx.version, (rel) => {
        rel.itch = { ...rel.itch, release: { project, channels: r.done, pushedAt: new Date().toISOString() } };
      });
    }
    return r.ok
      ? { store: "itch", ok: true, summary: `Released ${r.done.join(", ")} on ${project}.`, next: "If the page is still a draft, publish it on itch.io." }
      : { store: "itch", ok: false, unknown: true, summary: `butler failed on channel ${r.failed}. Check with \`butler status ${project}\` before retrying.` };
  },

  async status(ctx) {
    const out: Record<string, unknown> = { release: readState(ctx.root).releases[ctx.version]?.itch ?? null };
    for (const project of [cfg(ctx).test_project, cfg(ctx).project].filter(Boolean) as string[]) {
      const r = await run(tools.butler(), ["status", project], ctx.log, { quiet: true });
      out[project] = r.code === 0 ? r.stdout.trim() : `butler status failed: ${r.stderr.trim()}`;
    }
    return out;
  },
};
