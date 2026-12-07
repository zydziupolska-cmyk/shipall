# shipall
[![Glama MCP server](https://glama.ai/mcp/servers/zydziupolska-cmyk/shipall/badges/score.svg)](https://glama.ai/mcp/servers/zydziupolska-cmyk/shipall)
[![Listed on mcpservers.org](https://mcpservers.org/badge.svg)](https://mcpservers.org/servers/zydziupolska-cmyk/shipall)
**One game build, every store.** `shipall` uploads the same release to **Steam**, **itch.io**, **Xbox** and **Google Play** from one config file. It runs from your terminal, from CI, or through an AI agent over MCP.

```text
$ shipall push --release 1.2.0
Plan: push 1.2.0
  • steam: Upload depots windows→1001, linux→1002 of app 1000 and set the build live on branch 'beta'
  • itch: Push channels windows, linux to you/my-game-beta (test page) as version 1.2.0
  • xbox: upload the windows build as an MSIXVC2 PC package with makepkg, then wait for Partner Center
          to process it, then create playtest "My Game 1.2.0" for 2w, then publish it to its audience
Upload this build to the test targets? [y/N] y
…
✓ steam: Build 12345678 is live on branch 'beta'.
✓ itch: Pushed windows, linux to you/my-game-beta.
✓ xbox: Playtest pt-1 is Live with package 4b1c….
```

It works with any engine (Unity, Unreal, Godot, your own): you point it at the folders your build exports.

> Early release (0.1). The store adapters follow each store's official documentation and are tested against fakes of `steamcmd`, `butler`, `makepkg`, the `xbox` CLI and the Google Play Developer API. The itch.io and Google Play adapters ship a real game ([Phase](https://dynomic.itch.io/phase)). Reports from your first real upload to Steam and Xbox are very welcome. Not affiliated with Valve, itch.io, Microsoft or Google.

## How a release flows

| | `shipall push` (testers) | `shipall promote` (players) |
| --- | --- | --- |
| **Steam** | Uploads every depot with `steamcmd` and sets the build live on your **beta branch** | Sets that same build live on the **default branch** through the Steamworks Web API (`SetAppBuildLive`). Steam then asks for confirmation in the Steam Mobile app. Without a Web API key, it tells you which build to set live in Steamworks. |
| **itch.io** | `butler push` to your **test page** (`test_project`), if you have one | `butler push` to your public page |
| **Xbox** | `makepkg upload` → waits until Partner Center has processed the package → creates a **playtest** with the XBOX CLI and publishes it to your audience | Not done by shipall: Xbox releases go through certification |
| **Google Play** | Uploads the `.aab` and releases it on the **internal** testing track (or the track you choose) | Releases the **same version code** on **production**, to everyone or as a staged rollout. Google reviews it before players get it. |

Nothing reaches players without an explicit `promote`. `plan` changes nothing. `push` and `promote` show the plan and ask first; in CI, you pass `--yes`.

shipall records what reached each store in `.shipall/state.json`: the Steam build ID, the Xbox package and playtest, the Google Play version code. `promote` uses it to release exactly the build you tested. If a run is interrupted, running `push` again continues where it stopped: it doesn't upload a second Xbox package or create a second playtest.

## Install

```bash
npm install -g shipall      # or run it with: npx shipall
shipall init                # writes ship.yml
shipall doctor              # checks tools, logins and build folders
```

You also need the tools of the stores you use:

- **Steam:** [steamcmd](https://developer.valvesoftware.com/wiki/SteamCMD) and a dedicated build account. Log in once interactively (`steamcmd +login <account>`) so Steam Guard is done and the login is cached.
- **itch.io:** [butler](https://itch.io/docs/butler/), with `BUTLER_API_KEY` set or after `butler login`.
- **Xbox:** `makepkg` from the Xbox GDK (October 2026 or later, Windows) and the [XBOX CLI](https://github.com/xbox/cli), signed in with `xbox auth login`.
- **Google Play:** nothing to install. A service account key (see [Google Play setup](#google-play)).

## ship.yml

```yaml
game: My Game
version: 1.2.0            # or --release 1.2.0, or SHIPALL_VERSION

builds:                   # relative to ship.yml
  windows: builds/windows
  linux: builds/linux

stores:
  steam:
    app_id: 1000
    depots: { windows: 1001, linux: 1002 }
    beta_branch: beta

  itch:
    project: you/my-game
    test_project: you/my-game-beta     # optional restricted page for push
    # channels: { windows: win, linux: linux }   # default: the platform names

  xbox:
    store_id: 9N0000000000
    build: windows                     # or package: path/to/prebuilt.msixvc
    branch: Main
    auth: browser                      # or environment, for CI with a service principal
    playtest:
      name: "{game} {version}"
      duration: 2w
      audience_ids: ["1152921504606846976"]

  play:
    package: com.you.mygame
    bundle: build/app/outputs/bundle/release/app-release.aab
    track: internal                    # push releases here
    release_track: production          # promote moves the same version code here
    rollout: 1                         # e.g. 0.2 for a staged rollout to 20% of users
    # draft: true                      # while the app has never been published
    # release_notes: { en-US: "Bug fixes in {version}.", pl-PL: "Poprawki w {version}." }
```

### Browser and Android builds on itch.io

itch.io also hosts games played in the browser and Android apps. Add them as builds and shipall pushes each one to its own itch.io channel. Steam and Xbox ignore them.

```yaml
builds:
  web: build/web            # an HTML5 export; needs index.html
  android: build/game.apk   # a folder or a single .apk file
stores:
  itch:
    project: you/my-game
```

itch.io can't mark an upload as playable in the browser from the command line. After the first push of a web build, shipall reminds you to open **Edit game** once, set **Kind of project** to **HTML**, tick **This file will be played in the browser**, and set the embed size.

### Google Play

shipall talks to the Google Play Developer API directly, so there's no tool to install. Set it up once:

1. In [Google Cloud](https://console.cloud.google.com/), pick or create a project, enable the **Google Play Android Developer API**, and create a **service account** with a **JSON key**.
2. In **Play Console → Users and permissions**, invite the service account's email and let it release to your app's testing and production tracks.
3. Put the JSON key, or the path to the key file, in `GOOGLE_PLAY_SERVICE_ACCOUNT`.
4. Upload the app's very first build by hand in Play Console. Google requires that once per app; after it, shipall does the rest.

`push` uploads the bundle and releases it on the `track` (internal testing by default). `promote` releases the same version code on `release_track`, so players get exactly the build your testers had. Nothing changes on Google Play until shipall commits the whole edit, so a failed step leaves the store as it was. While an app has never been published, Google only accepts draft releases: set `draft: true` and start the rollout in Play Console.

Every upload needs a new `versionCode`. In Flutter it's the number after `+` in `pubspec.yaml` (`version: 1.0.3+12`).

### Credentials (environment variables)

| Variable | Used for |
| --- | --- |
| `STEAM_USERNAME` | The Steam build account |
| `STEAM_PASSWORD` | Optional. Leave it unset if you use a cached login, which is safer. When set, it's passed to steamcmd and masked in the output. |
| `STEAM_WEBAPI_KEY` | Publisher Web API key, for `promote` and `status` |
| `STEAM_CONFIRM_STEAMID` | SteamID of the account that confirms default-branch changes (required by Steam for released apps) |
| `BUTLER_API_KEY` | itch.io |
| `GOOGLE_PLAY_SERVICE_ACCOUNT` | Google Play: the service account's JSON key, or the path to it |
| `SHIPALL_STEAMCMD`, `SHIPALL_BUTLER`, `SHIPALL_MAKEPKG`, `SHIPALL_XBOX` | Paths to the tools, if they aren't on PATH |

## Commands

```text
shipall init                  write a sample ship.yml
shipall doctor                check tools, logins and build folders
shipall plan [push|promote]   what would happen; changes nothing
shipall push                  upload to test targets
shipall promote               release the pushed build to players
shipall status                local state and what the stores report
shipall mcp                   MCP server for AI agents

--release <v>  --only steam,itch,xbox,play  --config <file>  --yes  --json
```

Exit codes: `0` done, `1` a store failed, `2` usage or config error, `3` **a change's outcome is unknown**. On exit code 3, check the store before retrying.

## GitHub Actions

```yaml
- uses: zydziupolska-cmyk/shipall@v0.3
  with:
    command: push
    release: ${{ github.ref_name }}
  env:
    STEAM_USERNAME: ${{ secrets.STEAM_USERNAME }}
    BUTLER_API_KEY: ${{ secrets.BUTLER_API_KEY }}
    GOOGLE_PLAY_SERVICE_ACCOUNT: ${{ secrets.GOOGLE_PLAY_SERVICE_ACCOUNT }}
```

Install the store tools in earlier steps. To let `promote` run in a later workflow, commit `.shipall/state.json`, or pass it along as an artifact. Keep `.shipall/steam/` out of git.

## AI agents (MCP)

```bash
claude mcp add shipall -- npx -y shipall mcp                              # read-only (default)
claude mcp add shipall -e SHIPALL_MCP_MODE=push -- npx -y shipall mcp     # + push to test targets
claude mcp add shipall -e SHIPALL_MCP_MODE=release -- npx -y shipall mcp  # + promote
```

`npx -y -p shipall shipall-mcp` starts the same server, for clients that need a single command.

| Tool | What it does | Mode needed |
| --- | --- | --- |
| `shipall_init` | Creates a sample `ship.yml` | any |
| `shipall_doctor` | Checks tools, logins and build folders | any |
| `shipall_plan` | Shows what push or promote would do | any |
| `shipall_status` | What reached each store, and what the stores report | any |
| `shipall_push` | Uploads to test targets | `push` or `release` |
| `shipall_promote` | Releases to players; promote an earlier release to roll back | `release` |

Run it from the folder that has `ship.yml`. Every tool is listed in every mode. In a lower mode, `shipall_push` and `shipall_promote` change nothing and say how to enable them. Agents are told to show you the plan and get your approval first. `promote` is marked destructive, so your MCP client asks you before it runs.

For deeper Xbox work, such as Partner Center, XBOX services or PlayFab, pair it with [xbox-cli-mcp](https://github.com/zydziupolska-cmyk/xbox-cli-mcp).

## Used in the wild

[Phase: Neon Color Switch](https://dynomic.itch.io/phase), a Flutter game, ships to itch.io and [Google Play](https://play.google.com/store/apps/details?id=com.dynomic.phase) with shipall. The story of the port and the first release: [I ported my Flutter Android game to the browser and shipped it with one command](https://medium.com/@dynomic/i-ported-my-flutter-android-game-to-the-browser-and-shipped-it-with-one-command-35220ebbc989).

## Roadmap

Epic Games Store (BuildPatchTool) and GOG (Pipeline Builder) are next. Open an issue for the store you need.

## License

MIT © Krystian Żydanowicz (Dynomic.pro)
