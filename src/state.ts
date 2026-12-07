import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** What shipall did for each release, so `promote` and `status` know which build to act on. */
export interface ReleaseState {
  steam?: { buildId: string; branch: string; pushedAt: string; promotedAt?: string; promoteStatus?: string };
  itch?: { test?: { project: string; channels: string[]; pushedAt: string }; release?: { project: string; channels: string[]; pushedAt: string } };
  xbox?: { packageId?: string; uploadedAt?: string; playtestId?: string; playtestStatus?: string };
  play?: { versionCode: number; sha256: string; track: string; pushedAt: string; releaseTrack?: string; rollout?: number; promotedAt?: string };
}

export interface State {
  releases: Record<string, ReleaseState>;
}

export function stateDir(root: string): string {
  return join(root, ".shipall");
}

function stateFile(root: string): string {
  return join(stateDir(root), "state.json");
}

export function readState(root: string): State {
  const f = stateFile(root);
  if (!existsSync(f)) return { releases: {} };
  return JSON.parse(readFileSync(f, "utf8")) as State;
}

/** Saves after every step, so a crash halfway still records what reached a store. */
export function updateRelease(root: string, version: string, patch: (r: ReleaseState) => void): void {
  const state = readState(root);
  const release = (state.releases[version] ??= {});
  patch(release);
  mkdirSync(stateDir(root), { recursive: true });
  const tmp = stateFile(root) + ".tmp";
  writeFileSync(tmp, JSON.stringify(state, null, 2) + "\n");
  renameSync(tmp, stateFile(root));
}
