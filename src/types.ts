import type { Config } from "./config.js";
import type { Logger } from "./exec.js";

export type StoreName = "steam" | "itch" | "xbox" | "play";
export type Stage = "push" | "promote";

export interface Ctx {
  config: Config;
  root: string;
  version: string;
  log: Logger;
  /** Absolute path of a configured build folder. */
  buildDir(platform: string): string;
}

export interface PlannedStep {
  store: StoreName;
  stage: Stage;
  /** What will happen, in one line. */
  action: string;
  /** Present when the step won't run, with the reason. */
  skip?: string;
  /** Problems that would stop the step. */
  problems?: string[];
}

export interface Outcome {
  store: StoreName;
  ok: boolean;
  summary: string;
  /** What the user has to do next, if anything (confirm on a phone, submit in a portal, …). */
  next?: string;
  /** The outcome of a change is unknown: check the store before running it again. */
  unknown?: boolean;
}

export interface Check {
  ok: boolean;
  message: string;
}

export interface Store {
  name: StoreName;
  doctor(ctx: Ctx): Promise<Check[]>;
  plan(ctx: Ctx, stage: Stage): PlannedStep[];
  push(ctx: Ctx): Promise<Outcome>;
  promote(ctx: Ctx): Promise<Outcome>;
  status(ctx: Ctx): Promise<Record<string, unknown>>;
}
