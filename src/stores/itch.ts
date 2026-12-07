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

/** Channels shipall has already pushed to [project], in any release. */
function pushedBefore(ctx: Ctx, project: string): Set<string> {
  const seen = new Set<string>();
  for (const rel of Object.values(readState(ctx.root).releases)) {
    for (const p of [rel.itch?.test, rel.itch?.release]) {
      if (p?.project === project) p.channels.forEach((c) => seen.add(c));
    }
  }
  return seen;
}

/**
 * itch.io can't mark a channel as playable in the browser from butler: it's set
 * once on the game's page. So the hint only shows on the first push of the web channel.
 */
function webHint(ctx: Ctx, project: string, done: string[], before: Set<string>): string | undefined {
  const web = channels(ctx).find(([p]) => p === "web")?.[1];
  if (!web || !done.includes(web) || before.has(web)) return undefined;
  return `First upload of the web build only: on itch.io open ${project} → Edit game, set "Kind of project" to HTML, tick "This file will be played in the browser" for the ${web} upload, set the embed size (e.g. 450×800 for a portrait game) and save.`;
}

interface ButlerFailure {
  reason: string;
  hint?: string;
  /** itch.io refused before anything was uploaded, so a retry is safe. */
  beforeUpload: boolean;
}

/** Turns butler's output into the reason a push failed and what to do about it. */
export function explainButlerError(output: string, project: string): ButlerFailure {
  const lines = output.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const errorLine = [...lines].reverse().find((l) => /error|failed|denied|not found|invalid/i.test(l)) ?? lines.at(-1) ?? "no output";
  const reason = errorLine.replace(/^[•·*>\-\s]+/, "");
  if (/verify your account'?s email/i.test(output)) {
    return { reason, beforeUpload: true, hint: "Verify your itch.io email address (itch.io → Settings → Email addresses), then run the command again." };
  }
  if (/invalid api key|not logged in|please log in|unauthorized|\b401\b/i.test(output)) {
    return { reason, beforeUpload: true, hint: "Log butler in with `butler login`, or set BUTLER_API_KEY in CI." };
  }
  if (/game not found|could not find game|invalid game|\b404\b/i.test(output)) {
    return { reason, beforeUpload: true, hint: `Check stores.itch.project in ship.yml: the page ${project} must exist on itch.io and belong to the logged-in account.` };
  }
  if (/no such file|cannot find the (file|path)/i.test(output)) {
    return { reason, beforeUpload: true, hint: "Check the build path in ship.yml (run `shipall doctor`)." };
  }
  if (/creating build on remote server/i.test(output) && /api error/i.test(output)) {
    return { reason, beforeUpload: true };
  }
  return { reason, beforeUpload: false };
}

async function pushTo(
  ctx: Ctx,
  project: string,
): Promise<{ ok: boolean; failed?: string; failure?: ButlerFailure; done: string[] }> {
  const done: string[] = [];
  for (const [platform, channel] of channels(ctx)) {
    const r = await run(
      tools.butler(),
      ["push", ctx.buildDir(platform), `${project}:${channel}`, "--userversion", ctx.version, "--if-changed"],
      ctx.log,
    );
    if (r.code !== 0) return { ok: false, failed: channel, failure: explainButlerError(r.stdout + "\n" + r.stderr, project), done };
    done.push(channel);
  }
  return { ok: true, done };
}

function failed(project: string, r: { failed?: string; failure?: ButlerFailure; done: string[] }): Outcome {
  const f = r.failure!;
  const pushed = r.done.length ? ` Already pushed: ${r.done.join(", ")}.` : "";
  return {
    store: "itch",
    ok: false,
    unknown: !f.beforeUpload,
    summary: `butler failed on channel ${r.failed}: ${f.reason}.${pushed}` +
      (f.beforeUpload ? " Nothing was uploaded for this channel." : ` Check with \`butler status ${project}\` before retrying.`),
    next: f.hint,
  };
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
    const before = pushedBefore(ctx, project);
    const r = await pushTo(ctx, project);
    if (r.done.length) {
      updateRelease(ctx.root, ctx.version, (rel) => {
        rel.itch = { ...rel.itch, test: { project, channels: r.done, pushedAt: new Date().toISOString() } };
      });
    }
    return r.ok
      ? { store: "itch", ok: true, summary: `Pushed ${r.done.join(", ")} to ${project}.`, next: webHint(ctx, project, r.done, before) }
      : failed(project, r);
  },

  async promote(ctx) {
    const project = cfg(ctx).project;
    const before = pushedBefore(ctx, project);
    const r = await pushTo(ctx, project);
    if (r.done.length) {
      updateRelease(ctx.root, ctx.version, (rel) => {
        rel.itch = { ...rel.itch, release: { project, channels: r.done, pushedAt: new Date().toISOString() } };
      });
    }
    return r.ok
      ? {
          store: "itch",
          ok: true,
          summary: `Released ${r.done.join(", ")} on ${project}.`,
          // Only on the first release to this page: later releases go to a page that's already set up.
          next: before.size
            ? undefined
            : [webHint(ctx, project, r.done, before), "If the page is still a draft, publish it on itch.io."].filter(Boolean).join(" "),
        }
      : failed(project, r);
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
