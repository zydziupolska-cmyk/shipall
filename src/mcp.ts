import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { loadConfig } from "./config.js";
import { doctor, execute, exitCode, makeCtx, plan, resolveVersion, selectStores, status } from "./core.js";
import type { Logger } from "./exec.js";
import type { Stage } from "./types.js";

type Mode = "read-only" | "push" | "release";

function bufferLogger(): { log: Logger; lines: string[] } {
  const lines: string[] = [];
  const add = (prefix: string) => (m: string) => {
    lines.push(prefix + m);
    process.stderr.write(prefix + m + "\n");
  };
  return { log: { info: add(""), step: add("→ "), warn: add("! "), tool: add("") }, lines };
}

const common = {
  release: z.string().optional().describe("Version to ship. Defaults to SHIPALL_VERSION, then version: in ship.yml."),
  only: z.array(z.enum(["steam", "itch", "xbox"])).optional().describe("Only these stores."),
};

export function createMcpServer(configFile: string, mode: Mode): McpServer {
  const server = new McpServer(
    { name: "shipall", version: "0.1.0" },
    {
      instructions: [
        "shipall ships one game build to Steam, itch.io and Xbox, as configured in ship.yml.",
        "Run shipall_doctor first, then shipall_plan. Show the user the plan before any push or promote and wait for their approval.",
        "push uploads to test targets (Steam beta branch, itch test page, Xbox playtest). promote releases to players.",
        `This server runs in '${mode}' mode` +
          (mode === "read-only" ? ": only doctor, plan and status are available (set SHIPALL_MCP_MODE=push or release)." : "."),
      ].join("\n"),
    },
  );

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
    "shipall_doctor",
    { title: "Check store tools and logins", description: "Checks that steamcmd, butler, makepkg and the xbox CLI are installed and signed in, and that build folders exist.", inputSchema: common, annotations: READ },
    async ({ release, only }) => {
      const { ctx, stores } = setup(release, only);
      return text(await doctor(ctx, stores));
    },
  );

  server.registerTool(
    "shipall_plan",
    {
      title: "Plan a push or promote",
      description: "Shows exactly what push or promote would do in each store, and any problem that would stop it. Changes nothing.",
      inputSchema: { stage: z.enum(["push", "promote"]).default("push"), ...common },
      annotations: { ...READ, openWorldHint: false },
    },
    async ({ stage, release, only }) => {
      const { ctx, stores } = setup(release, only);
      return text({ version: ctx.version, stage, steps: plan(ctx, stage as Stage, stores) });
    },
  );

  server.registerTool(
    "shipall_status",
    { title: "Release status", description: "What shipall did for the release, and what each store reports.", inputSchema: common, annotations: READ },
    async ({ release, only }) => {
      const { ctx, stores } = setup(release, only);
      return text(await status(ctx, stores));
    },
  );

  const stageTool = (stage: Stage, title: string, description: string) =>
    server.registerTool(
      `shipall_${stage}`,
      {
        title,
        description: description + " Only after the user approved the plan from shipall_plan. Can take a long time (Xbox processing can take up to an hour).",
        inputSchema: { ...common, approved_plan: z.string().min(10).describe("One sentence: what the user approved, for the record.") },
        annotations: { readOnlyHint: false, destructiveHint: stage === "promote", idempotentHint: false, openWorldHint: true },
      },
      async ({ release, only, approved_plan }) => {
        const { ctx, stores, lines } = setup(release, only);
        ctx.log.info(`approved: ${approved_plan}`);
        const outcomes = await execute(ctx, stage, stores);
        const code = exitCode(outcomes);
        return text({ version: ctx.version, stage, outcomes, exitCode: code, log: lines.slice(-80) }, code !== 0);
      },
    );

  if (mode === "push" || mode === "release") {
    stageTool("push", "Push to test targets", "Uploads the build to Steam's beta branch, itch's test page and an Xbox playtest.");
  }
  if (mode === "release") {
    stageTool("promote", "Release to players", "Sets the pushed Steam build live on the default branch and pushes to itch's public page.");
  }
  return server;
}

export async function startMcp(configFile: string): Promise<void> {
  const mode = (process.env.SHIPALL_MCP_MODE || "read-only") as Mode;
  if (!["read-only", "push", "release"].includes(mode)) throw new Error(`SHIPALL_MCP_MODE must be read-only, push or release.`);
  await createMcpServer(configFile, mode).connect(new StdioServerTransport());
}
