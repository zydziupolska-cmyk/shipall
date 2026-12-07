import { existsSync, readFileSync } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";
import { parse } from "yaml";
import { z } from "zod";

/** Every build a project can have. web and android are itch.io-only (Google Play takes an .aab: stores.play.bundle). */
const PLATFORMS = ["windows", "linux", "macos", "web", "android"] as const;
export type Platform = (typeof PLATFORMS)[number];
/** Builds Steam depots can carry. */
const DESKTOP = ["windows", "linux", "macos"] as const;

const steamSchema = z.object({
  app_id: z.coerce.number().int().positive(),
  depots: z
    .partialRecord(z.enum(PLATFORMS), z.coerce.number().int().positive())
    .refine((d) => Object.keys(d).every((p) => (DESKTOP as readonly string[]).includes(p)), {
      message: "Steam depots take windows, linux or macos builds; web and android builds go to itch.io.",
    }),
  beta_branch: z
    .string()
    .min(1)
    .refine((b) => !["default", "public"].includes(b.toLowerCase()), {
      message: "beta_branch can't be the default branch: Steam doesn't allow setting it live on upload. Use `shipall promote`.",
    }),
  username_env: z.string().default("STEAM_USERNAME"),
  password_env: z.string().default("STEAM_PASSWORD"),
  webapi_key_env: z.string().default("STEAM_WEBAPI_KEY"),
  confirm_steamid_env: z.string().default("STEAM_CONFIRM_STEAMID"),
});

const itchSchema = z.object({
  project: z.string().regex(/^[^/\s]+\/[^/\s]+$/, "Use user/game"),
  test_project: z.string().regex(/^[^/\s]+\/[^/\s]+$/, "Use user/game").optional(),
  channels: z.partialRecord(z.enum(PLATFORMS), z.string().min(1)).optional(),
});

const xboxSchema = z
  .object({
    store_id: z.string().min(1),
    build: z.enum(PLATFORMS).optional(),
    package: z.string().optional(),
    branch: z.string().default("Main"),
    auth: z.enum(["browser", "environment"]).default("browser"),
    playtest: z
      .object({
        name: z.string().default("{game} {version}"),
        duration: z.string().default("2w"),
        audience_ids: z.array(z.string()).default([]),
        publish: z.boolean().default(true),
      })
      .default({ name: "{game} {version}", duration: "2w", audience_ids: [], publish: true }),
    wait_minutes: z.number().positive().default(60),
  })
  .refine((x) => Boolean(x.build) !== Boolean(x.package), {
    message: "Set exactly one of xbox.build (a folder from builds, packaged as MSIXVC2 for PC) or xbox.package (a prebuilt package).",
  })
  .refine((x) => !x.build || x.build === "windows", {
    message: "xbox.build must be the windows build: makepkg packages loose files only for PC.",
  });

const playSchema = z.object({
  package: z.string().regex(/^[A-Za-z][\w]*(\.[A-Za-z][\w]*)+$/, "Use the app's package name, e.g. com.studio.game"),
  bundle: z
    .string()
    .min(1)
    .refine((b) => /\.aab$/i.test(b), { message: "Google Play takes an Android App Bundle: point bundle at the .aab file." }),
  track: z.string().min(1).default("internal"),
  release_track: z.string().min(1).default("production"),
  rollout: z.number().gt(0).max(1).default(1),
  draft: z.boolean().default(false),
  release_notes: z.record(z.string(), z.string().max(500)).optional(),
  credentials_env: z.string().default("GOOGLE_PLAY_SERVICE_ACCOUNT"),
});

export const configSchema = z.object({
  game: z.string().min(1),
  version: z.string().optional(),
  builds: z.partialRecord(z.enum(PLATFORMS), z.string().min(1)).default({}),
  stores: z
    .object({ steam: steamSchema.optional(), itch: itchSchema.optional(), xbox: xboxSchema.optional(), play: playSchema.optional() })
    .refine((s) => s.steam || s.itch || s.xbox || s.play, { message: "Configure at least one store." }),
});

export type Config = z.infer<typeof configSchema>;
export type SteamConfig = z.infer<typeof steamSchema>;
export type ItchConfig = z.infer<typeof itchSchema>;
export type XboxConfig = z.infer<typeof xboxSchema>;
export type PlayConfig = z.infer<typeof playSchema>;

export interface LoadedConfig {
  config: Config;
  file: string;
  root: string;
}

export const DEFAULT_CONFIG_FILE = "ship.yml";

export function loadConfig(file = DEFAULT_CONFIG_FILE, cwd = process.cwd()): LoadedConfig {
  const path = isAbsolute(file) ? file : resolve(cwd, file);
  if (!existsSync(path)) throw new UserError(`No ${file} here. Run \`shipall init\` to create one.`);
  let raw: unknown;
  try {
    raw = parse(readFileSync(path, "utf8"));
  } catch (e) {
    throw new UserError(`${file} isn't valid YAML: ${(e as Error).message}`);
  }
  const result = configSchema.safeParse(raw);
  if (!result.success) {
    const lines = result.error.issues.map((i) => `  ${i.path.join(".") || "(root)"}: ${i.message}`);
    throw new UserError(`${file} has problems:\n${lines.join("\n")}`);
  }
  const config = result.data;
  const root = dirname(path);
  checkReferences(config);
  return { config, file: path, root };
}

function checkReferences(c: Config): void {
  const missing = (p: string, where: string) => {
    if (!(p in c.builds)) throw new UserError(`${where} refers to the ${p} build, but builds has no ${p} folder.`);
  };
  if (c.stores.steam) for (const p of Object.keys(c.stores.steam.depots)) missing(p, "stores.steam.depots");
  if (c.stores.itch?.channels) for (const p of Object.keys(c.stores.itch.channels)) missing(p, "stores.itch.channels");
  if (c.stores.xbox?.build) missing(c.stores.xbox.build, "stores.xbox.build");
}

/** An error to show the user without a stack trace. */
export class UserError extends Error {}

export const SAMPLE_CONFIG = `# shipall: one release, every store. Docs: https://github.com/zydziupolska-cmyk/shipall
game: My Game
version: 1.0.0            # or pass --release 1.0.0

builds:                   # folders with your exported builds, relative to this file
                          # (windows, linux, macos; web and android go to itch.io only;
                          #  android can also be a single .apk file)
  windows: builds/windows
  linux: builds/linux
  # macos: builds/macos

stores:
  steam:
    app_id: 1000
    depots:
      windows: 1001
      linux: 1002
    beta_branch: beta     # \`push\` sets the build live here; \`promote\` makes it the default
    # Credentials come from environment variables:
    #   STEAM_USERNAME (a build account; log in once with steamcmd so it's cached)
    #   STEAM_WEBAPI_KEY and STEAM_CONFIRM_STEAMID, for promote and status

  itch:
    project: you/my-game
    # test_project: you/my-game-beta   # a restricted page for \`push\`; without it, itch gets the build on \`promote\`
    # Credentials: BUTLER_API_KEY

  # xbox:
  #   store_id: 9N0000000000
  #   build: windows        # packaged as MSIXVC2 for PC by makepkg (or set package: path/to/prebuilt)
  #   playtest:
  #     name: "{game} {version}"
  #     duration: 2w
  #     audience_ids: []
  #   # Needs makepkg (Xbox GDK) and the XBOX CLI, signed in with \`xbox auth login\`.

  # play:                   # Google Play
  #   package: com.you.mygame
  #   bundle: build/app/outputs/bundle/release/app-release.aab
  #   track: internal       # \`push\` releases here; \`promote\` moves the same version code to release_track
  #   release_track: production
  #   rollout: 1            # e.g. 0.2 for a staged rollout to 20% of users
  #   # draft: true         # while the app has never been published
  #   # release_notes: { en-US: "Bug fixes in {version}." }
  #   # Credentials: GOOGLE_PLAY_SERVICE_ACCOUNT (the service account's JSON key, or its path)
`;
