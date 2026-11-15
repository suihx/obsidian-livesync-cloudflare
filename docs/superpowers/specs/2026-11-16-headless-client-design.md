# Headless LiveSync client — design

**Date:** 2026-11-16
**Status:** approved in conversation

## Intent

A vault on a machine where Obsidian is often closed should keep syncing to this
Worker. Add `scripts/setup-headless-client.mjs`: install the upstream headless
CLI (`self-hosted-livesync-cli`), configure it from the vault's **own** existing
settings, and run it as a systemd user service. This makes "always-on" sync a
first-class companion to the server, so edits made without opening Obsidian
still reach the server and every other device.

## What exists today

- `scripts/livesync-config.mjs` already recovers a vault's secrets. The plugin
  encrypts its sensitive settings with a **fixed** default config passphrase
  (`*rHGMPtr6oWw7VSa3W3wpa8fT8U`), so `readVault` / `decryptValue` can yield the
  E2EE passphrase, the id-derivation key, and the CouchDB connection.
- `scripts/vault-doctor.mjs` shows two things we need: the legacy
  `encryptedCouchDBConnection` fallback, and a reader that tolerates a vault
  with an empty `activeConfigurationId` (which `readVault` rejects, though the
  vault still syncs).
- `scripts/generate-setup-uri.sh` and `scripts/rotate-password.mjs` generate
  setup URIs; `src/landing.ts` renders the setup page (`id="v-uri"`,
  `id="v-pass"`), which `readSetupPage` parses.
- Upstream `vrtmrz/obsidian-livesync` provides the CLI (tag **1.0.50**, matching
  the installed plugin) plus `src/apps/cli/deploy/install.sh` and
  `livesync-cli.service`.
- The `notes` vault at `/home/taxin/Documents/notes` syncs to the deployed
  Worker (`live.obsidian-sync.workers.dev`).

## Goals

1. One non-interactive script starts a headless daemon for a given vault,
   reusing the vault's own recovered secrets — no retyping, no Obsidian.
2. Daemon state (PouchDB + settings) lives **outside** the vault; the vault
   gains no files of its own.
3. Runs as a systemd **user** service: starts at login, restarts on failure, and
   optionally keeps running with no active session (`loginctl enable-linger`).
4. Idempotent; `--uninstall` reverses it; unrelated vaults are never touched.
5. No secret is ever printed, logged, or written into the repo.

## Non-goals

- Changing the Worker, its secrets, or the setup page.
- Onboarding a brand-new vault with no existing LiveSync config (that stays the
  plugin / setup-URI flow).
- Windows or macOS service management.
- Syncing more than one vault per invocation.

## Anti-goals (a failure even if it "works")

- Two LiveSync writers on the same vault (plugin + daemon) at once.
- The daemon mirroring foreign vault content or resurrecting deleted files.
- Secrets in argv, logs, journal, shell history, or the transcript.
- Silently desyncing because the CLI settings differ from the vault's E2EE
  settings (`idDerivationVersion`, path obfuscation, chunker).

## Constraints / verified facts

- Free tier only; no Worker change.
- Node `^22.18.0 || >=24.11.0` (present as a **mise shim**); systemd user units
  do not inherit the shell PATH, so the unit must set `Environment=PATH=`
  (or use an absolute Node path).
- Upstream rule: one CLI process per database directory; never run it alongside
  the plugin's LiveSync on one vault.
- Server DB `vault` holds 823 tombstones + 299 live metadata docs; 299 live ≈
  the vault's ~304 files. Deleted docs are skipped by mirror (no resurrections).
- The `notes` vault has an empty `activeConfigurationId`, so the daemon config
  must come from the legacy `encryptedCouchDBConnection`.

## Approaches considered

1. **Configure from the vault's own `data.json` (chosen).** Decrypt the vault's
   E2EE passphrase, id key, and connection (modern `remoteConfigurations`, or
   legacy `encryptedCouchDBConnection`), build CLI settings with plaintext
   fields, install the upstream CLI, run it as a systemd user service. Nothing
   is typed; works with Obsidian closed.
2. **Setup-URI import.** Read the URI + passphrase from the gated page
   (`readSetupPage`) or Obsidian and feed `livesync-cli setup`. Works, but needs
   the page password and an extra encrypt/decrypt hop — kept as the fallback for
   a vault that uses a custom (non-default) config passphrase.
3. **Docker image.** An extra runtime layer for no benefit on a desktop. Dropped.
4. **Keep Obsidian running + autostart.** Sync stops the moment its window is
   closed, which defeats a workflow that edits without Obsidian. Dropped.

## Design

1. **Script:** `scripts/setup-headless-client.mjs` (+ `npm run headless:setup`),
   with pure, testable helpers exported for `node:test` coverage:
   - `resolveStateDir(vaultDir)` → `~/.local/share/livesync-cli/<vault-name>`
     (`$XDG_DATA_HOME` aware).
   - `readDaemonSettings(vaultDir)` → CLI settings derived from the vault
     (legacy and modern paths), reusing `livesync-config.mjs`.
   - `renderUnit({ bin, stateDir, vaultDir, nodePath })` → unit text.
   - `installSteps(...)` / `uninstallSteps(...)` for the side-effecting parts,
     behind an adapter so tests never touch git, npm, or systemd.
2. **Secrets:** the vault's protected fields stay **encrypted** in
   `<stateDir>/.livesync/settings.json` (mode `0600`), and the CLI decrypts them
   with its own built-in default passphrase (the same one the plugin uses when
   `configPassphraseStore` is empty). The script only verifies that default
   works and refuses a vault with a custom config passphrase. (Implementation
   note: an earlier draft wrote plaintext secrets and a plaintext
   `idDerivationKey`; the real CLI requires the *encrypted*
   `encryptedIdDerivationKey` for `idDerivationVersion === 1`, so the encrypted
   form is both required and safer.)
3. **Install:** shallow clone upstream at the pinned tag into
   `~/.local/share/src/obsidian-livesync`, `npm install` + CLI build, then place
   a production payload at `~/.local/lib/livesync-cli` and a wrapper at
   `~/.local/bin/livesync-cli` (as upstream `deploy/install.sh` does).
4. **Preflight (safety gate):** `sync` the daemon DB from the server, then
   `mirror` into a **throwaway** directory and compare its file set with the
   vault (expect ≈299). Abort, changing nothing in the vault, if foreign paths
   or resurrections appear. `--skip-preflight` opts out explicitly.
5. **Service:** our own `~/.config/systemd/user/livesync-cli.service`
   (`ExecStart=~/.local/bin/livesync-cli <stateDir> --vault <vault>`,
   `Restart=on-failure`, explicit `Environment=PATH=`). `enable --now`, then
   `loginctl enable-linger` (unless `--no-linger`).
6. **One writer:** the script never edits the vault's plugin; it prints the
   exact step to turn **off** plugin LiveSync on that machine after the daemon
   is verified. Phone/other devices unchanged.
7. **Uninstall (`--uninstall`):** disable+stop the service, remove the unit,
   payload, wrapper, and state dir; leave the vault untouched; remind to
   re-enable the plugin.

## Rollback

`npm run headless:setup -- --uninstall --vault <dir>`, then re-enable the
plugin's LiveSync. The vault was never modified by the daemon.

## My calls (correct any)

- State outside the vault under `~/.local/share/livesync-cli/<name>`.
- Build the CLI from official source at the pinned tag; no third-party artifact.
- Disable plugin LiveSync on the PC after the daemon is verified.
- `enable-linger` by default.

## Left to the builder

- Exact `setup`/`mirror`/`daemon` flags on the 1.0.50 build; confirm the legacy
  connection object's field names.
- The precise Node path for `Environment=PATH` on a mise host.
- Whether `buildProfile` is reused directly or a slimmer settings builder is
  clearer for the CLI's needs.
