import { spawn } from "node:child_process";

export interface ExecResult {
  code: number;
  stdout: string;
  stderr: string;
}

export interface Logger {
  info(msg: string): void;
  step(msg: string): void;
  warn(msg: string): void;
  tool(line: string): void; // a line of a tool's output
}

export const tools = {
  steamcmd: () => process.env.SHIPALL_STEAMCMD || "steamcmd",
  butler: () => process.env.SHIPALL_BUTLER || "butler",
  makepkg: () => process.env.SHIPALL_MAKEPKG || "makepkg",
  xbox: () => process.env.SHIPALL_XBOX || "xbox",
};

/** Values never to print: passwords and keys passed on a command line. */
export function redact(args: string[], secrets: string[]): string[] {
  const live = secrets.filter((s) => s && s.length >= 4);
  return args.map((a) => live.reduce((acc, s) => acc.split(s).join("***"), a));
}

/**
 * Runs a store tool without a shell. A .js/.mjs/.cjs path runs under this Node,
 * so test doubles work on every OS.
 */
export function run(
  bin: string,
  args: string[],
  log: Logger,
  { secrets = [], env = {}, quiet = false }: { secrets?: string[]; env?: Record<string, string>; quiet?: boolean } = {},
): Promise<ExecResult> {
  const viaNode = /\.(c|m)?js$/i.test(bin);
  const file = viaNode ? process.execPath : bin;
  const argv = viaNode ? [bin, ...args] : args;
  if (!quiet) log.tool(`$ ${[bin, ...redact(args, secrets)].join(" ")}`);
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let child;
    try {
      child = spawn(file, argv, { env: { ...process.env, ...env }, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    } catch (e) {
      resolve({ code: 127, stdout: "", stderr: String(e) });
      return;
    }
    const onLine = (chunk: Buffer, sink: "out" | "err") => {
      const text = chunk.toString();
      if (sink === "out") stdout += text;
      else stderr += text;
      if (!quiet) for (const line of redact(text.split(/\r?\n/), secrets)) if (line.trim()) log.tool(`  ${line}`);
    };
    child.stdout!.on("data", (c: Buffer) => onLine(c, "out"));
    child.stderr!.on("data", (c: Buffer) => onLine(c, "err"));
    child.on("error", (e: NodeJS.ErrnoException) => {
      resolve({
        code: 127,
        stdout,
        stderr: e.code === "ENOENT" ? `${bin} not found. Install it or set its SHIPALL_* path variable.` : String(e),
      });
    });
    child.on("close", (code) => resolve({ code: code ?? 1, stdout, stderr }));
  });
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
