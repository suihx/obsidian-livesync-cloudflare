# Headless LiveSync client

LiveSync is an Obsidian plugin: while Obsidian is closed, nothing watches the
vault folder, so edits made outside the app are only picked up the next time it
opens. `scripts/setup-headless-client.mjs` (`npm run headless:setup`) installs
the upstream headless CLI and runs it as a **systemd user service**, so a vault
keeps syncing with Obsidian never running.

## What it does

1. Builds the daemon's settings from the vault's own plugin `data.json`.
   Nothing is retyped and Obsidian is never needed: the plugin encrypts its
   sensitive fields with a fixed default config passphrase, which the CLI also
   resolves to the same default, so those fields are kept **encrypted** and the
   daemon decrypts them itself. The script only verifies that the default
   passphrase works, so a vault that uses a custom config passphrase is refused
   rather than silently broken. (No passphrase, password, or key is ever written
   in plaintext.)
2. Builds the upstream `self-hosted-livesync-cli` from source at a pinned tag
   and installs it under `~/.local`.
3. Writes the daemon's own settings (mode `0600`) and a systemd **user** unit,
   then enables the unit and `loginctl enable-linger` so it survives logout.
4. Runs a **preflight** first: it syncs the daemon database from the server and
   compares that file set with the vault. If the database holds files the vault
   does not (foreign or resurrected content), it stops before enabling anything.

## One writer per vault

Never run the daemon and the plugin's LiveSync on the same vault at once; two
writers churn and conflict. After the daemon is verified, turn **off** LiveSync
inside the Obsidian plugin for that vault on that machine. Other devices (for
example a phone) are unaffected and keep using the plugin.

The script refuses to start a second writer when the vault's `data.json` still
has `liveSync: true`, unless you pass `--force`. It warns when Obsidian is open.

## Usage

```sh
# Show the plan and change nothing
npm run headless:setup -- --vault ~/Documents/notes --print

# Install and enable the daemon
npm run headless:setup -- --vault ~/Documents/notes

# Stop and remove everything it installed
npm run headless:setup -- --uninstall --vault ~/Documents/notes
```

| Option | Effect |
| --- | --- |
| `--vault <dir>` | The vault to sync (required). |
| `--tag <ref>` | Upstream CLI tag to build (default `1.0.50`). |
| `--skip-preflight` | Skip the database-versus-vault comparison. |
| `--force` | Allow setup while the plugin still syncs this vault. |
| `--no-linger` | Do not run `loginctl enable-linger`. |
| `--print` | Print the plan and change nothing. |
| `--help` | Show usage. |

## Where things live

Nothing is written inside the vault. State and binaries stay in the user's home:

| Path | Purpose |
| --- | --- |
| `$XDG_DATA_HOME/livesync-cli/<vault>/` | Daemon database and settings (`.livesync/settings.json`, mode `0600`). |
| `~/.local/share/src/obsidian-livesync/` | Upstream checkout used to build the CLI. |
| `~/.local/lib/livesync-cli/` | The built CLI payload. |
| `~/.local/bin/livesync-cli` | Wrapper that pins the interpreter. |
| `~/.config/systemd/user/livesync-cli.service` | The user unit. |

## Requirements

- Node.js `^22.18.0 || >=24.11.0`, `git`, and `npm`.
- A vault already configured in the LiveSync plugin (this script does not
  onboard a new vault — use the plugin's setup wizard or `npm run setup:uri`).
- The script recovers secrets only when the plugin uses its **default** config
  passphrase. A custom config passphrase is refused with a message: in that case
  create a Setup URI in the plugin and import it there instead.

## Notes

- Your `node` may be a version-manager shim (for example mise). systemd user
  services do not inherit your shell `PATH`, so the script records the absolute
  Node path in the wrapper and sets `Environment=PATH=` in the unit. Re-run
  `npm run headless:setup` after a Node upgrade that changes that path.
- The unit `Restart=on-failure` with `RestartSec=10`; inspect it with
  `systemctl --user status livesync-cli` and `journalctl --user -u livesync-cli`.

## Verify

```sh
systemctl --user is-enabled livesync-cli   # enabled
systemctl --user status livesync-cli       # active (running)
loginctl show-user "$USER" -p Linger --value
```

With Obsidian closed, edit a file in the vault from a shell and confirm it
reaches the server (for example the Worker's `/vault` `update_seq` rises).

## Rollback

```sh
npm run headless:setup -- --uninstall --vault ~/Documents/notes
```

This stops and disables the unit and removes the unit file, wrapper, payload,
and daemon state. The vault itself was never modified, so re-enabling LiveSync
in the plugin restores the previous behavior.
