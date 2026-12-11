import { existsSync, writeFileSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { loadConfig, SAMPLE_CONFIG } from "./config.js";
import { doctor, execute, exitCode, makeCtx, plan, resolveVersion, selectStores, status } from "./core.js";
import type { Logger } from "./exec.js";
import type { Stage } from "./types.js";

export type Mode = "read-only" | "push" | "release";

const VERSION = "0.3.1";

function bufferLogger(): { log: Logger; lines: string[] } {
  const lines: string[] = [];
  const add = (prefix: string) => (m: string) => {
    lines.push(prefix + m);
    process.stderr.write(prefix + m + "\n");
  };
  return { log: { info: add(""), step: add("→ "), warn: add("! "), tool: add("") }, lines };
}

const common = {
  release: z
    .string()
    .optional()
    .describe("Release version, e.g. \"1.2.0\". Defaults to SHIPALL_VERSION, then the version in ship.yml."),
  only: z
    .array(z.enum(["steam", "itch", "xbox", "play"]))
    .optional()
    .describe("Act on these stores only. Defaults to every store configured in ship.yml."),
};

/** Which modes allow a stage. */
function allowed(stage: Stage, mode: Mode): boolean {
  return stage === "push" ? mode !== "read-only" : mode === "release";
}

export function createMcpServer(configFile: string, mode: Mode): McpServer {
  const server = new McpServer(
    { name: "shipall", version: VERSION },
    {
      instructions: [
        "shipall releases one game build to Steam, itch.io, Xbox and Google Play, as described in ship.yml in the working folder.",
        "Release lifecycle: shipall_init (once) → shipall_doctor → shipall_plan → shipall_push (testers) → shipall_status → shipall_promote (players).",
        "Always show the user the plan from shipall_plan and get their approval before shipall_push or shipall_promote.",
        "To roll back, run shipall_promote with an earlier release version that was pushed before.",
        `Mode: '${mode}'. push needs SHIPALL_MCP_MODE=push or release; promote needs release. In a lower mode those tools explain how to enable them and change nothing.`,
      ].join("\n"),
    },
  );

  const configPath = isAbsolute(configFile) ? configFile : resolve(process.cwd(), configFile);
  const setup = (release?: string, only?: string[]) => {
    const loaded = loadConfig(configFile);
    const { log, lines } = bufferLogger();
    const ctx = makeCtx(loaded, resolveVersion(loaded, release), log);
    return { ctx, stores: selectStores(ctx, only), lines };
  };
  const text = (data: unknown, isError = false) => ({
    content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }],
    isError,
  });
  const READ = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true } as const;

  server.registerTool(
    "shipall_init",
    {
      title: "Create ship.yml",
      description:
        "Creates a commented sample ship.yml in the working folder, to be filled in with the game's build folders and store IDs (Steam app and depots, itch.io project, Xbox Store ID, Google Play package and .aab). Use it once, when the project has no ship.yml yet. Refuses to overwrite an existing file. Returns the path and the next steps.",
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async () => {
      if (existsSync(configPath)) return text({ created: false, path: configPath, message: "ship.yml already exists; edit it instead." }, true);
      writeFileSync(configPath, SAMPLE_CONFIG);
      return text({
        created: true,
        path: configPath,
        next: "Ask the user for the build folders and store IDs, fill them in, then run shipall_doctor.",
      });
    },
  );

  server.registerTool(
    "shipall_doctor",
    {
      title: "Check tools, logins and builds",
      description:
        "Checks that each configured store can be used: steamcmd, butler, makepkg and the XBOX CLI are installed, the needed logins and environment variables are set (for Google Play, that the service account key can sign in), and the build folders and app bundle exist. Changes nothing. Run it before the first push and whenever a push fails. Returns a list of checks per store, each with ok and a message saying how to fix it.",
      inputSchema: common,
      annotations: READ,
    },
    async ({ release, only }) => {
      const { ctx, stores } = setup(release, only);
      return text(await doctor(ctx, stores));
    },
  );

  server.registerTool(
    "shipall_plan",
    {
      title: "Plan a push or promote",
      description:
        "Shows exactly what shipall_push (stage push) or shipall_promote (stage promote) would do in each store: which depots, channels and packages go where, which steps are skipped and why, and any problem that would stop a step. Changes nothing. Show the result to the user before pushing or promoting.",
      inputSchema: {
        stage: z.enum(["push", "promote"]).default("push").describe("push: upload to test targets. promote: release to players."),
        ...common,
      },
      annotations: { ...READ, openWorldHint: false },
    },
    async ({ stage, release, only }) => {
      const { ctx, stores } = setup(release, only);
      return text({ version: ctx.version, stage, steps: plan(ctx, stage as Stage, stores), allowedInThisMode: allowed(stage as Stage, mode) });
    },
  );

  server.registerTool(
    "shipall_status",
    {
      title: "Release status",
      description:
        "Reports what shipall did for a release (Steam build ID and branch, itch.io channels, Xbox package and playtest, Google Play version code and tracks) and what each store reports now: Steam build history (with STEAM_WEBAPI_KEY), itch.io channel status, Xbox packages and playtests, Google Play tracks. Changes nothing. Use it after a push to see when processing is done, and before a promote.",
      inputSchema: common,
      annotations: READ,
    },
    async ({ release, only }) => {
      const { ctx, stores } = setup(release, only);
      return text(await status(ctx, stores));
    },
  );

  const stageTool = (stage: Stage, title: string, description: string, enable: string) =>
    server.registerTool(
      `shipall_${stage}`,
      {
        title,
        description,
        inputSchema: {
          ...common,
          approved_plan: z.string().min(10).describe("One sentence: what the user approved from shipall_plan, kept in the log."),
        },
        annotations: { readOnlyHint: false, destructiveHint: stage === "promote", idempotentHint: false, openWorldHint: true },
      },
      async ({ release, only, approved_plan }) => {
        if (!allowed(stage, mode)) {
          return text({ changed: false, disabled: true, mode, message: `${title} is disabled in '${mode}' mode. ${enable}` }, true);
        }
        const { ctx, stores, lines } = setup(release, only);
        ctx.log.info(`approved: ${approved_plan}`);
        const outcomes = await execute(ctx, stage, stores);
        const code = exitCode(outcomes);
        return text({ version: ctx.version, stage, outcomes, exitCode: code, outcomeUnknown: code === 3, log: lines.slice(-80) }, code !== 0);
      },
    );

  stageTool(
    "push",
    "Push to testers",
    "Uploads the release to every store's test target: Steam (steamcmd, build set live on the beta branch), itch.io (butler, test page, if configured) and Xbox (makepkg upload, waits for Partner Center to process it, creates and publishes a playtest) and Google Play (uploads the .aab and releases it on the test track, internal by default). Testers get it; players don't. Re-running continues an interrupted push without a second Xbox package or playtest. Can take up to an hour on Xbox. Returns one outcome per store; outcomeUnknown means check the store with shipall_status before retrying.",
    "The user can allow it by restarting the server with SHIPALL_MCP_MODE=push (or release).",
  );
  stageTool(
    "promote",
    "Release to players",
    "Releases a pushed build to players: sets the same Steam build live on the default branch through the Steamworks Web API (Steam then asks for confirmation in the Steam Mobile app) pushes the build to the public itch.io page, and releases the same Google Play version code on the release track (production by default, optionally as a staged rollout; Google reviews it before players get it). Xbox is skipped, because Xbox releases go through certification. To roll back, promote an earlier release version that was pushed before. Returns one outcome per store, with next steps the user must take.",
    "The user can allow it by restarting the server with SHIPALL_MCP_MODE=release.",
  );

  return server;
}

export async function startMcp(configFile: string): Promise<void> {
  const mode = (process.env.SHIPALL_MCP_MODE || "read-only") as Mode;
  if (!["read-only", "push", "release"].includes(mode)) throw new Error("SHIPALL_MCP_MODE must be read-only, push or release.");
  await createMcpServer(configFile, mode).connect(new StdioServerTransport());
}
