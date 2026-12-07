#!/usr/bin/env node
import { existsSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline/promises";
import { DEFAULT_CONFIG_FILE, loadConfig, SAMPLE_CONFIG, UserError } from "./config.js";
import { doctor, execute, exitCode, makeCtx, plan, resolveVersion, selectStores, status } from "./core.js";
import type { Logger } from "./exec.js";
import type { Outcome, PlannedStep, Stage } from "./types.js";

export const VERSION = "0.3.0";

const HELP = `shipall ${VERSION}: ship one game build to Steam, itch.io, Xbox and Google Play.

Usage: shipall <command> [options]

Commands:
  init                Write a sample ship.yml
  doctor              Check that the store tools, logins and build folders are ready
  plan [push|promote] Show what push (default) or promote would do; changes nothing
  push                Upload to every store's test target: Steam beta branch,
                      itch test page, Xbox playtest, Google Play internal track
  promote             Release the pushed build: Steam default branch, itch public page,
                      Google Play production track
  status              Show what shipall did for the release, and what the stores report
  mcp                 Run as an MCP server on stdio (for AI agents)

Options:
  --release <version> Version to ship (else SHIPALL_VERSION, else version: in ship.yml)
  --only <stores>     Comma-separated subset, e.g. --only steam,itch
  --config <file>     Config file (default ship.yml)
  --yes, -y           Don't ask before push or promote (needed without a terminal)
  --json              Write the result as JSON on stdout
  --help, --version

Exit codes: 0 done, 1 a store failed, 2 usage or config error,
            3 a change's outcome is unknown (check the store before retrying).`;

interface Args {
  command?: string;
  rest: string[];
  release?: string;
  only?: string[];
  config: string;
  yes: boolean;
  json: boolean;
}

function parseArgs(argv: string[]): Args {
  const a: Args = { rest: [], config: DEFAULT_CONFIG_FILE, yes: false, json: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const value = () => {
      const v = argv[++i];
      if (v === undefined || v.startsWith("--")) throw new UserError(`${arg} needs a value.`);
      return v;
    };
    if (arg === "--release") a.release = value();
    else if (arg === "--only") a.only = value().split(",").map((s) => s.trim()).filter(Boolean);
    else if (arg === "--config") a.config = value();
    else if (arg === "--yes" || arg === "-y") a.yes = true;
    else if (arg === "--json") a.json = true;
    else if (arg.startsWith("-")) throw new UserError(`Unknown option ${arg}. See shipall --help.`);
    else if (!a.command) a.command = arg;
    else a.rest.push(arg);
  }
  return a;
}

const color = process.stderr.isTTY && !process.env.NO_COLOR;
const paint = (code: string, s: string) => (color ? `\x1b[${code}m${s}\x1b[0m` : s);

export const consoleLogger: Logger = {
  info: (m) => process.stderr.write(m + "\n"),
  step: (m) => process.stderr.write(paint("1", `→ ${m}`) + "\n"),
  warn: (m) => process.stderr.write(paint("33", `! ${m}`) + "\n"),
  tool: (l) => process.stderr.write(paint("2", l) + "\n"),
};

function printPlan(steps: PlannedStep[], stage: Stage, version: string): void {
  const log = consoleLogger;
  log.info(paint("1", `Plan: ${stage} ${version}`));
  for (const s of steps) {
    if (s.skip) log.info(`  ${paint("2", `– ${s.store}: skipped. ${s.skip}`)}`);
    else if (s.problems?.length) log.info(`  ${paint("31", `✗ ${s.store}: ${s.action}`)}\n${s.problems.map((p) => `      ${p}`).join("\n")}`);
    else log.info(`  • ${s.store}: ${s.action}`);
  }
}

function printOutcomes(outcomes: Outcome[]): void {
  for (const o of outcomes) {
    const mark = o.ok ? paint("32", "✓") : o.unknown ? paint("33", "?") : paint("31", "✗");
    consoleLogger.info(`${mark} ${o.store}: ${o.summary}`);
    if (o.next) consoleLogger.info(`    next: ${o.next}`);
  }
}

async function confirm(question: string): Promise<boolean> {
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  const answer = (await rl.question(`${question} [y/N] `)).trim().toLowerCase();
  rl.close();
  return answer === "y" || answer === "yes";
}

async function main(argv: string[]): Promise<number> {
  if (argv.includes("--version")) {
    process.stdout.write(VERSION + "\n");
    return 0;
  }
  if (argv.length === 0 || argv.includes("--help") || argv.includes("-h") || argv[0] === "help") {
    process.stdout.write(HELP + "\n");
    return argv.length ? 0 : 2;
  }
  const args = parseArgs(argv);
  if (!args.command) throw new UserError("No command. See shipall --help.");
  const out = (data: unknown) => args.json && process.stdout.write(JSON.stringify(data, null, 2) + "\n");

  switch (args.command) {
    case "init": {
      if (existsSync(args.config)) throw new UserError(`${args.config} already exists.`);
      writeFileSync(args.config, SAMPLE_CONFIG);
      consoleLogger.info(`Wrote ${args.config}. Fill it in, then run \`shipall doctor\`.`);
      return 0;
    }
    case "mcp": {
      const { startMcp } = await import("./mcp.js");
      await startMcp(args.config);
      return -1; // keep running
    }
  }

  const loaded = loadConfig(args.config);
  const version = resolveVersion(loaded, args.release);
  const ctx = makeCtx(loaded, version, consoleLogger);
  const stores = selectStores(ctx, args.only);

  switch (args.command) {
    case "doctor": {
      const result = await doctor(ctx, stores);
      out(result);
      let ok = true;
      for (const [store, checks] of Object.entries(result)) {
        consoleLogger.info(paint("1", store));
        for (const c of checks) {
          ok &&= c.ok;
          consoleLogger.info(`  ${c.ok ? paint("32", "✓") : paint("31", "✗")} ${c.message}`);
        }
      }
      return ok ? 0 : 1;
    }
    case "plan": {
      const stage = (args.rest[0] ?? "push") as Stage;
      if (stage !== "push" && stage !== "promote") throw new UserError("Use `shipall plan push` or `shipall plan promote`.");
      const steps = plan(ctx, stage, stores);
      out(steps);
      printPlan(steps, stage, version);
      return steps.some((s) => s.problems?.length) ? 1 : 0;
    }
    case "push":
    case "promote": {
      const stage = args.command as Stage;
      const steps = plan(ctx, stage, stores);
      printPlan(steps, stage, version);
      if (steps.every((s) => s.skip)) {
        consoleLogger.info("Nothing to do.");
        out([]);
        return 0;
      }
      if (!args.yes) {
        if (!process.stdin.isTTY) throw new UserError(`${stage} changes what players or testers get. Pass --yes to run it without a terminal.`);
        const what = stage === "promote" ? "Release this build to players" : "Upload this build to the test targets";
        if (!(await confirm(`${what}?`))) {
          consoleLogger.info("Nothing changed.");
          return 1;
        }
      }
      const outcomes = await execute(ctx, stage, stores);
      out(outcomes);
      printOutcomes(outcomes);
      return exitCode(outcomes);
    }
    case "status": {
      const result = await status(ctx, stores);
      if (args.json) out(result);
      else process.stdout.write(JSON.stringify(result, null, 2) + "\n");
      return 0;
    }
    default:
      throw new UserError(`Unknown command '${args.command}'. See shipall --help.`);
  }
}

main(process.argv.slice(2)).then(
  (code) => {
    if (code >= 0) process.exitCode = code;
  },
  (e) => {
    if (e instanceof UserError) {
      consoleLogger.info(paint("31", `✗ ${e.message}`));
      process.exitCode = 2;
    } else {
      consoleLogger.info(paint("31", `✗ ${e?.stack ?? e}`));
      process.exitCode = 1;
    }
  },
);
