#!/usr/bin/env node
// `shipall-mcp`: starts the MCP server directly, for clients and directories that run a bare command.
import { startMcp } from "./mcp.js";

const i = process.argv.indexOf("--config");
startMcp(i > -1 ? process.argv[i + 1] : "ship.yml").catch((e) => {
  process.stderr.write(`shipall-mcp: ${e?.message ?? e}\n`);
  process.exit(1);
});
