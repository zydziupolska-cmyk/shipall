import { createHash, createSign } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import type { PlayConfig } from "../config.js";
import { readState, updateRelease } from "../state.js";
import type { Check, Ctx, Outcome, PlannedStep, Store } from "../types.js";

const API = () => process.env.SHIPALL_PLAY_API || "https://androidpublisher.googleapis.com";
const SCOPE = "https://www.googleapis.com/auth/androidpublisher";

function cfg(ctx: Ctx): PlayConfig {
  return ctx.config.stores.play!;
}

export function bundlePath(ctx: Ctx): string {
  const b = cfg(ctx).bundle;
  return isAbsolute(b) ? b : resolve(ctx.root, b);
}

interface ServiceAccount {
  client_email: string;
  private_key: string;
  token_uri?: string;
}

/** The service account key: the JSON itself, or a path to the JSON file. */
export function readServiceAccount(ctx: Ctx): { account?: ServiceAccount; problem?: string } {
  const name = cfg(ctx).credentials_env;
  const raw = process.env[name]?.trim();
  if (!raw) return { problem: `${name} isn't set: put the service account's JSON key in it, or the path to the key file.` };
  let text = raw;
  if (!raw.startsWith("{")) {
    const path = isAbsolute(raw) ? raw : resolve(ctx.root, raw);
    if (!existsSync(path)) return { problem: `${name} points to ${path}, which doesn't exist.` };
    text = readFileSync(path, "utf8");
  }
  try {
    const a = JSON.parse(text) as ServiceAccount;
    if (!a.client_email || !a.private_key) return { problem: `${name} isn't a service account key: client_email or private_key is missing.` };
    return { account: a };
  } catch {
    return { problem: `${name} isn't valid JSON.` };
  }
}

const b64url = (b: Buffer | string) => Buffer.from(b).toString("base64url");

/** OAuth 2.0 for service accounts: a signed JWT exchanged for an access token. */
async function accessToken(account: ServiceAccount): Promise<string> {
  const tokenUrl = process.env.SHIPALL_PLAY_TOKEN_URL || account.token_uri || "https://oauth2.googleapis.com/token";
  const now = Math.floor(Date.now() / 1000);
  const head = b64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const claims = b64url(JSON.stringify({ iss: account.client_email, scope: SCOPE, aud: tokenUrl, iat: now, exp: now + 3600 }));
  const signer = createSign("RSA-SHA256");
  signer.update(`${head}.${claims}`);
  const jwt = `${head}.${claims}.${b64url(signer.sign(account.private_key))}`;
  const res = await fetch(tokenUrl, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion: jwt }),
  });
  const body = (await res.json().catch(() => ({}))) as { access_token?: string; error?: string; error_description?: string };
  if (!res.ok || !body.access_token) {
    throw new PlayError(res.status, `sign-in failed: ${body.error_description || body.error || `HTTP ${res.status}`}`, true);
  }
  return body.access_token;
}

/** A failed call. beforeCommit: nothing changed in Google Play, so a retry is safe. */
export class PlayError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly beforeCommit: boolean,
  ) {
    super(message);
  }
}

/** What to do about a Play API error, in plain words. */
export function explainPlayError(status: number, message: string, pkg: string): string | undefined {
  if (/sign-in failed/i.test(message)) {
    return "Check the service account key: it may be revoked, or the JSON may be from another project. Create a new key in Google Cloud → IAM → Service accounts if needed.";
  }
  if (/has not been used in project|is disabled|SERVICE_DISABLED/i.test(message)) {
    return "Enable the Google Play Android Developer API in the service account's Google Cloud project, wait a few minutes, then retry.";
  }
  if (/only releases with status draft/i.test(message)) {
    return "This app hasn't been published on Google Play yet, so it only takes draft releases. Set stores.play.draft: true, then start the rollout in Play Console.";
  }
  if (/version code .*(already been used|already used)/i.test(message)) {
    return "Every upload needs a new versionCode. Raise it and build again (in Flutter, the +N in pubspec.yaml's version: 1.0.3+12).";
  }
  if (status === 404 || /package not found|no application was found/i.test(message)) {
    return `The app ${pkg} must exist in Play Console, and its very first build has to be uploaded there by hand once. Check stores.play.package too.`;
  }
  if (status === 401 || status === 403) {
    return "In Play Console → Users and permissions, invite the service account's email and give it permission to release to this app's tracks.";
  }
  return undefined;
}

/** A small client for one edit: Google Play applies all its changes at commit, or none. */
class PlayApi {
  constructor(
    private token: string,
    private pkg: string,
    private ctx: Ctx,
  ) {}

  private async call<T>(method: string, path: string, body?: unknown, upload?: Buffer): Promise<T> {
    const base = upload ? `${API()}/upload/androidpublisher/v3` : `${API()}/androidpublisher/v3`;
    const url = `${base}/applications/${encodeURIComponent(this.pkg)}${path}${upload ? "?uploadType=media" : ""}`;
    this.ctx.log.tool(`$ ${method} ${url.replace(API(), "")}`);
    const headers: Record<string, string> = { authorization: `Bearer ${this.token}` };
    if (upload) headers["content-type"] = "application/octet-stream";
    else if (body !== undefined) headers["content-type"] = "application/json";
    let res: Response;
    try {
      res = await fetch(url, { method, headers, body: upload ? new Uint8Array(upload) : body !== undefined ? JSON.stringify(body) : undefined });
    } catch (e) {
      // A commit that never answered may still have gone through.
      throw new PlayError(0, `request failed: ${(e as Error).message}`, !path.endsWith(":commit"));
    }
    const text = await res.text();
    if (!res.ok) {
      let message = text.slice(0, 300);
      try {
        message = (JSON.parse(text) as { error?: { message?: string } }).error?.message ?? message;
      } catch {}
      throw new PlayError(res.status, `HTTP ${res.status}: ${message}`, !path.endsWith(":commit") || res.status < 500);
    }
    return (text ? JSON.parse(text) : {}) as T;
  }

  openEdit() {
    return this.call<{ id: string }>("POST", "/edits", {}).then((e) => e.id);
  }
  uploadBundle(edit: string, data: Buffer) {
    return this.call<{ versionCode: number; sha256?: string }>("POST", `/edits/${edit}/bundles`, undefined, data);
  }
  setTrack(edit: string, track: string, release: Record<string, unknown>) {
    return this.call("PUT", `/edits/${edit}/tracks/${encodeURIComponent(track)}`, { track, releases: [release] });
  }
  listTracks(edit: string) {
    return this.call<{ tracks?: unknown[] }>("GET", `/edits/${edit}/tracks`);
  }
  commit(edit: string) {
    return this.call("POST", `/edits/${edit}:commit`);
  }
  discard(edit: string) {
    return this.call("DELETE", `/edits/${edit}`).catch(() => undefined);
  }
}

async function connect(ctx: Ctx): Promise<PlayApi> {
  const { account, problem } = readServiceAccount(ctx);
  if (!account) throw new PlayError(0, problem!, true);
  return new PlayApi(await accessToken(account), cfg(ctx).package, ctx);
}

function releaseNotes(ctx: Ctx): Array<{ language: string; text: string }> | undefined {
  const notes = cfg(ctx).release_notes;
  if (!notes) return undefined;
  return Object.entries(notes).map(([language, text]) => ({
    language,
    text: text.replaceAll("{version}", ctx.version).replaceAll("{game}", ctx.config.game),
  }));
}

/** The release on a track: a draft, a staged rollout, or everyone. */
function release(ctx: Ctx, versionCode: number, rollout: number): Record<string, unknown> {
  const r: Record<string, unknown> = { name: ctx.version, versionCodes: [String(versionCode)] };
  if (cfg(ctx).draft) r.status = "draft";
  else if (rollout < 1) Object.assign(r, { status: "inProgress", userFraction: rollout });
  else r.status = "completed";
  const notes = releaseNotes(ctx);
  if (notes) r.releaseNotes = notes;
  return r;
}

function describe(ctx: Ctx, rollout: number): string {
  if (cfg(ctx).draft) return "as a draft (finish it in Play Console)";
  return rollout < 1 ? `to ${Math.round(rollout * 100)}% of users` : "to everyone on the track";
}

function failure(ctx: Ctx, e: unknown, what: string): Outcome {
  const err = e instanceof PlayError ? e : new PlayError(0, (e as Error).message, false);
  const safe = err.beforeCommit;
  return {
    store: "play",
    ok: false,
    unknown: !safe,
    summary: `${what} failed: ${err.message}.` + (safe ? " Nothing changed on Google Play." : " Check Play Console before retrying."),
    next: explainPlayError(err.status, err.message, cfg(ctx).package),
  };
}

const sha256 = (data: Buffer) => createHash("sha256").update(data).digest("hex");

export const play: Store = {
  name: "play",

  async doctor(ctx) {
    const checks: Check[] = [];
    const { account, problem } = readServiceAccount(ctx);
    if (!account) {
      checks.push({ ok: false, message: problem! });
      return checks;
    }
    checks.push({ ok: true, message: `service account key found (${account.client_email})` });
    try {
      await accessToken(account);
      checks.push({ ok: true, message: "the service account can sign in to Google" });
    } catch (e) {
      const err = e as PlayError;
      checks.push({ ok: false, message: `${err.message}. ${explainPlayError(err.status, err.message, cfg(ctx).package) ?? ""}`.trim() });
    }
    return checks;
  },

  plan(ctx, stage): PlannedStep[] {
    const p = cfg(ctx);
    if (stage === "push") {
      return [{ store: "play", stage, action: `Upload ${p.bundle} to ${p.package} and release it on the '${p.track}' track ${describe(ctx, 1)}` }];
    }
    const pushed = readState(ctx.root).releases[ctx.version]?.play;
    if (!pushed) {
      return [{ store: "play", stage, action: `Release on the '${p.release_track}' track`, skip: `No Google Play upload of ${ctx.version} yet: run push first.` }];
    }
    return [{ store: "play", stage, action: `Release version code ${pushed.versionCode} on the '${p.release_track}' track ${describe(ctx, p.rollout)}` }];
  },

  async push(ctx) {
    const p = cfg(ctx);
    const data = readFileSync(bundlePath(ctx));
    const hash = sha256(data);
    const before = readState(ctx.root).releases[ctx.version]?.play;
    if (before && before.sha256 === hash && before.track === p.track) {
      return { store: "play", ok: true, summary: `Version code ${before.versionCode} of ${ctx.version} is already on the '${p.track}' track; nothing uploaded.` };
    }
    let api: PlayApi;
    let edit: string | undefined;
    try {
      api = await connect(ctx);
      edit = await api.openEdit();
      const bundle = await api.uploadBundle(edit, data);
      ctx.log.info(`  uploaded, version code ${bundle.versionCode}`);
      await api.setTrack(edit, p.track, release(ctx, bundle.versionCode, 1));
      await api.commit(edit);
      updateRelease(ctx.root, ctx.version, (rel) => {
        rel.play = { versionCode: bundle.versionCode, sha256: hash, track: p.track, pushedAt: new Date().toISOString() };
      });
      return {
        store: "play",
        ok: true,
        summary: `Version code ${bundle.versionCode} is on the '${p.track}' track ${describe(ctx, 1)}.`,
        next: p.draft ? `Open Play Console → ${p.package} → Testing to start the rollout.` : undefined,
      };
    } catch (e) {
      if (edit && (e as PlayError).beforeCommit !== false) await api!.discard(edit);
      return failure(ctx, e, "Google Play upload");
    }
  },

  async promote(ctx) {
    const p = cfg(ctx);
    const pushed = readState(ctx.root).releases[ctx.version]?.play;
    if (!pushed) return { store: "play", ok: false, summary: `No Google Play upload of ${ctx.version}: run push first.` };
    let api: PlayApi;
    let edit: string | undefined;
    try {
      api = await connect(ctx);
      edit = await api.openEdit();
      await api.setTrack(edit, p.release_track, release(ctx, pushed.versionCode, p.rollout));
      await api.commit(edit);
      updateRelease(ctx.root, ctx.version, (rel) => {
        Object.assign(rel.play!, { releaseTrack: p.release_track, rollout: p.rollout, promotedAt: new Date().toISOString() });
      });
      const production = p.release_track === "production" && !p.draft;
      return {
        store: "play",
        ok: true,
        summary: `Version code ${pushed.versionCode} is on the '${p.release_track}' track ${describe(ctx, p.rollout)}.`,
        next: p.draft
          ? `Open Play Console → ${p.package} → Production to send the release for review.`
          : production
            ? "Google Play reviews the release before players get it; Play Console → Publishing overview shows its status."
            : undefined,
      };
    } catch (e) {
      if (edit && (e as PlayError).beforeCommit !== false) await api!.discard(edit);
      return failure(ctx, e, "Google Play release");
    }
  },

  async status(ctx) {
    const local = readState(ctx.root).releases[ctx.version]?.play ?? null;
    if (!readServiceAccount(ctx).account) return { release: local, remote: `Set ${cfg(ctx).credentials_env} to read the tracks from Google Play.` };
    try {
      const api = await connect(ctx);
      const edit = await api.openEdit();
      const tracks = await api.listTracks(edit);
      await api.discard(edit);
      return { release: local, tracks: tracks.tracks ?? [] };
    } catch (e) {
      return { release: local, remote: (e as Error).message };
    }
  },
};
