# Headless LiveSync client — implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** `scripts/setup-headless-client.mjs` configures a vault's own machine to
keep syncing with this Worker with Obsidian closed, by installing the upstream
headless CLI and running it as a systemd user service.

**Architecture:** One runnable `.mjs` (pure helpers + a thin adapter-based
orchestrator, matching `scripts/vault-doctor.mjs`). Secrets are recovered from
the vault's own `data.json` via the existing `scripts/livesync-config.mjs`, so
nothing is retyped and Obsidian is never needed. Daemon state lives outside the
vault; a systemd user unit starts the daemon at login.

**Tech Stack:** Node.js `^22.18.0 || >=24.11.0`, `node:test`, Bash + systemd
user units, the upstream `self-hosted-livesync-cli` (tag `1.0.50`).

**Spec:** `docs/superpowers/specs/2026-11-16-headless-client-design.md`

## Global Constraints

- Free tier only; no Worker, secret, or setup-page change.
- Node `^22.18.0 || >=24.11.0`. The service must not depend on the shell PATH;
  pin an absolute Node path in the wrapper.
- Daemon state (`PouchDB` + settings) lives under
  `$XDG_DATA_HOME/livesync-cli/<vault-name>`, **never** inside the vault; the
  vault gains no files of its own.
- Settings file mode is `0600`.
- Never print, log, or write a secret (passphrase, password, blob, URI) to
  stdout, the journal, the repo, or the transcript. Error messages name the
  problem, not the value.
- Exactly one LiveSync writer per vault: never start the daemon while the
  vault's plugin has `liveSync === true`.
- Upstream identity: pinned tag `1.0.50`; derive settings so the E2EE passphrase,
  `idDerivationKey`, `idDerivationVersion`, path obfuscation, and chunker match
  the vault exactly.
- Idempotent; `--uninstall` reverses setup and never touches the vault. Two-space
  indentation, single quotes, semicolons, kebab-case files, camelCase functions.

## Review Focus

Inputs and failure modes the spec implies; tests pin each in the owning task.

1. **Custom config passphrase** (`configPassphraseStore` set): decryption of the
   vault's fields fails — the script must stop with a message naming the config
   passphrase and write nothing (Task 1).
2. **Legacy-only vault** (empty `activeConfigurationId`, no usable
   `remoteConfigurations`): derive from `encryptedCouchDBConnection` (Task 1).
3. **Preflight sees database paths absent from the vault** (foreign/resurrected
   content): abort before touching the vault or enabling the unit (Tasks 3, 5).
4. **Plugin still syncing the same vault / Obsidian running**: refuse to start a
   second writer unless `--force` (Task 5).
5. **`--uninstall` on a machine with nothing installed**, and uninstall must
   never remove vault content (Task 5).

---

### Task 1: Recover daemon settings from a vault

**Files:**
- Create: `scripts/setup-headless-client.mjs`
- Test: `test/setup-headless-client.test.mjs`
- Modify: `package.json` (`test:secrets` list)

**Interfaces:**
- Consumes: `configPassphrase`, `decryptValue`, `isEncryptedBlob`,
  `parseRemote` from `scripts/livesync-config.mjs`; `makeVault` from
  `test/helpers/vault-fixture.mjs`.
- Produces:
  - `deriveDaemonSettings(data, { decrypt = decryptValue } = {}) =>
    Promise<{ settings, connectionSource }>`
    where `connectionSource` is `'remoteConfigurations'` or `'legacy'`, and
    `settings` is a plain-object CLI settings ready to JSON.stringify.

- [ ] **Step 1: Write the failing tests** — `test/setup-headless-client.test.mjs`

```js
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { deriveDaemonSettings } from '../scripts/setup-headless-client.mjs';
import { makeVault } from './helpers/vault-fixture.mjs';

const dataOf = async (vault) => JSON.parse(await readFile(vault.dataPath, 'utf8'));

test('derives plaintext settings from a modern remote configuration', async () => {
  const vault = await makeVault();
  const { settings, connectionSource } = await deriveDaemonSettings(await dataOf(vault));
  assert.equal(connectionSource, 'remoteConfigurations');
  assert.equal(settings.couchDB_URI, 'https://host.test');
  assert.equal(settings.couchDB_USER, 'admin');
  assert.equal(settings.couchDB_PASSWORD, vault.password);
  assert.equal(settings.couchDB_DBNAME, 'vault');
  assert.equal(settings.passphrase, vault.e2eePassphrase);
  assert.equal(settings.idDerivationKey, vault.idDerivationKey);
  assert.equal(settings.encryptedPassphrase, '');
  assert.equal(settings.encryptedCouchDBConnection, '');
  assert.equal(settings.encryptedIdDerivationKey, '');
  assert.equal(settings.liveSync, true);
  assert.equal(settings.isConfigured, true);
});

test('falls back to the legacy connection without an active remote', async () => {
  const vault = await makeVault({ activeConfigurationId: '' });
  const { settings, connectionSource } = await deriveDaemonSettings(await dataOf(vault));
  assert.equal(connectionSource, 'legacy');
  assert.equal(settings.couchDB_PASSWORD, vault.password);
  assert.equal(settings.couchDB_DBNAME, 'vault');
});

test('refuses a vault that uses a custom config passphrase', async () => {
  const vault = await makeVault();
  const data = await dataOf(vault);
  data.configPassphraseStore = 'a-chosen-passphrase';
  await assert.rejects(() => deriveDaemonSettings(data), /config passphrase/i);
});

test('refuses a vault with no LiveSync secrets', async () => {
  await assert.rejects(() => deriveDaemonSettings({}), /LiveSync/i);
});
```

- [ ] **Step 2: Run the tests and watch them fail**

Run: `node --test test/setup-headless-client.test.mjs`
Expected: FAIL — `deriveDaemonSettings` is not exported / not a function.

- [ ] **Step 3: Implement `deriveDaemonSettings` in `scripts/setup-headless-client.mjs`**

Import `configPassphrase, decryptValue, isEncryptedBlob, parseRemote` from
`./livesync-config.mjs`. Derive the config passphrase; decrypt
`encryptedPassphrase` and `encryptedIdDerivationKey`. Pick the connection: a
non-empty `activeConfigurationId` whose `remoteConfigurations[id].uri` decrypts
to a `sls+…` URI via `parseRemote`; otherwise `JSON.parse(decrypt(
encryptedCouchDBConnection))` for `couchDB_URI/USER/PASSWORD/DBNAME`. Clone
`data` and override: `couchDB_URI = 'https://' + host`, `couchDB_USER/PASSWORD/
DBNAME`, `passphrase = e2eePassphrase`, `idDerivationKey`, `encrypt: true`,
`liveSync: true`, `isConfigured: true`, `usePluginSync: false`,
`configPassphraseStore: ''`, the three `encrypted*` fields `''`,
`remoteConfigurations: {}`, `activeConfigurationId: ''`. Wrap every decrypt in
try/catch and rethrow `new Error('the vault\'s LiveSync secrets could not be
decrypted — it uses a custom config passphrase; run the plugin\'s Copy Setup URI
instead')`. Throw `new Error('this vault has no LiveSync configuration')` when
`encryptedPassphrase` is absent.

- [ ] **Step 4: Add the new test to `package.json` `test:secrets`** (append
  `test/setup-headless-client.test.mjs` to the existing `node --test` list).

- [ ] **Step 5: Run the tests and confirm they pass**

Run: `node --test test/setup-headless-client.test.mjs`
Expected: PASS (4 tests).

- [ ] **Step 6: Commit**

```bash
git add scripts/setup-headless-client.mjs test/setup-headless-client.test.mjs package.json
git commit -m "Add daemon settings derivation for a headless client"
```

---

### Task 2: State paths, wrapper, and unit rendering

**Files:**
- Modify: `scripts/setup-headless-client.mjs`
- Test: `test/setup-headless-client.test.mjs`

**Interfaces:**
- Produces:
  - `resolveStateDir(vaultDir, { dataHome } = {}) => string`
  - `renderWrapper(nodePath, cliJs) => string`
  - `renderUnit({ bin, stateDir, vaultDir, nodeBinDir }) => string`

- [ ] **Step 1: Write the failing tests**

```js
test('state dir lives under the data home and is named for the vault', () => {
  assert.equal(resolveStateDir('/v/notes', { dataHome: '/data' }), '/data/livesync-cli/notes');
});

test('the wrapper pins an absolute node path', () => {
  const w = renderWrapper('/opt/node/bin/node', '/lib/dist/index.cjs');
  assert.match(w, /exec "\/opt\/node\/bin\/node" "\/lib\/dist\/index\.cjs" "\$@"/);
});

test('the unit runs the wrapper against the state dir and vault', () => {
  const unit = renderUnit({
    bin: '/home/u/.local/bin/livesync-cli',
    stateDir: '/home/u/.local/share/livesync-cli/notes',
    vaultDir: '/home/u/Documents/notes',
    nodeBinDir: '/opt/node/bin',
  });
  assert.match(unit, /ExecStart=\/home\/u\/\.local\/bin\/livesync-cli \/home\/u\/\.local\/share\/livesync-cli\/notes --vault \/home\/u\/Documents\/notes/);
  assert.match(unit, /Restart=on-failure/);
  assert.match(unit, /Environment=PATH=\/opt\/node\/bin:/);
  assert.match(unit, /WantedBy=default.target/);
});
```

- [ ] **Step 2: Run the tests and watch them fail** —
  `node --test test/setup-headless-client.test.mjs` → FAIL (not exported).

- [ ] **Step 3: Implement the three helpers**

`resolveStateDir` = `join(dataHome ?? (process.env.XDG_DATA_HOME ||
join(homedir(), '.local', 'share')), 'livesync-cli', basename(vaultDir))`.
`renderWrapper` = `#!/usr/bin/env bash` + `exec "<nodePath>" "<cliJs>" "$@"`.
`renderUnit` returns the upstream unit shape (see
`src/apps/cli/deploy/livesync-cli.service` semantics): `[Unit]` Description/
`After=network-online.target`/`Wants=network-online.target`; `[Service]`
`Type=exec`, `ExecStart=<bin> <stateDir> --vault <vaultDir>`, `Restart=on-failure`,
`RestartSec=10`, `TimeoutStartSec=300`, journal output, `LimitNOFILE=65536`,
`Environment=PATH=<nodeBinDir>:/usr/local/bin:/usr/bin:/bin`; `[Install]`
`WantedBy=default.target`.

- [ ] **Step 4: Run the tests and confirm they pass** (7 tests).

- [ ] **Step 5: Commit**

```bash
git add scripts/setup-headless-client.mjs test/setup-headless-client.test.mjs
git commit -m "Render headless-client state paths, wrapper and systemd unit"
```

---

### Task 3: Read the daemon's file list and gate on it

**Files:**
- Modify: `scripts/setup-headless-client.mjs`
- Test: `test/setup-headless-client.test.mjs`

**Interfaces:**
- Produces:
  - `parseLs(stdout) => string[]` (first tab-separated field of each non-empty line)
  - `compareFileSets(dbPaths, vaultPaths) => { ok, foreign, missing }`
    (`ok` is `foreign.length === 0`; sets are compared after normalising a
    leading `./`)

- [ ] **Step 1: Write the failing tests**

```js
test('parses ls output to bare paths', () => {
  assert.deepEqual(parseLs('a.md\t10\t1\t2-abc\nfolder/b.md\t20\t3\t4-def*\n'), ['a.md', 'folder/b.md']);
});

test('flags database files that are not in the vault', () => {
  const report = compareFileSets(['a.md', 'x.md'], ['a.md']);
  assert.equal(report.ok, false);
  assert.deepEqual(report.foreign, ['x.md']);
});

test('passes when the database is a subset of the vault', () => {
  const report = compareFileSets(['a.md'], ['a.md', 'b.md']);
  assert.equal(report.ok, true);
  assert.deepEqual(report.missing, ['b.md']);
});
```

- [ ] **Step 2: Run the tests and watch them fail.**

- [ ] **Step 3: Implement `parseLs` and `compareFileSets`** (normalise `./`,
  compare as sets, sort the result arrays).

- [ ] **Step 4: Run the tests and confirm they pass** (10 tests).

- [ ] **Step 5: Commit**

```bash
git add scripts/setup-headless-client.mjs test/setup-headless-client.test.mjs
git commit -m "Compare daemon database files against the vault"
```

---

### Task 4: Arguments and the printed plan

**Files:**
- Modify: `scripts/setup-headless-client.mjs`
- Test: `test/setup-headless-client.test.mjs`

**Interfaces:**
- Produces:
  - `DEFAULT_TAG = '1.0.50'`
  - `parseArgs(argv) => { vaultDir, tag, uninstall, skipPreflight, force, print, noLinger, help }`
    (uses `flagValue` from `scripts/livesync-cli.mjs`; unknown flags throw)
  - `setupPlan({ vaultDir, stateDir, tag, connectionSource }) => string[]`
    — the ordered side effects, described; `--print` prints exactly these and
    exits without touching anything.

- [ ] **Step 1: Write the failing tests**

```js
test('parses the vault flag and defaults', () => {
  const args = parseArgs(['--vault', '/v']);
  assert.equal(args.vaultDir, '/v');
  assert.equal(args.tag, DEFAULT_TAG);
  assert.equal(args.uninstall, false);
  assert.throws(() => parseArgs(['--nope']), /unknown argument/);
});

test('the plan names every side effect without performing one', () => {
  const steps = setupPlan({ vaultDir: '/v', stateDir: '/s', tag: '1.0.50', connectionSource: 'legacy' });
  assert.ok(steps.some((s) => /settings\.json/.test(s)));
  assert.ok(steps.some((s) => /systemctl --user enable --now livesync-cli/.test(s)));
  assert.ok(steps.some((s) => /loginctl enable-linger/.test(s)));
});
```

- [ ] **Step 2: Run the tests and watch them fail.**

- [ ] **Step 3: Implement `parseArgs` and `setupPlan`** (also `--uninstall`,
  `--skip-preflight`, `--force`, `--print`, `--help`, `--tag <ref>`).

- [ ] **Step 4: Run the tests and confirm they pass** (12 tests).

- [ ] **Step 5: Commit**

```bash
git add scripts/setup-headless-client.mjs test/setup-headless-client.test.mjs
git commit -m "Add headless-client arguments and printed plan"
```

---

### Task 5: Side effects behind an adapter

**Files:**
- Modify: `scripts/setup-headless-client.mjs`
- Test: `test/setup-headless-client.test.mjs`

**Interfaces:**
- Produces:
  - `runSetup(args, adapter) => Promise<{ changed, steps }>`
  - `runUninstall(args, adapter) => Promise<{ changed }>`
  - adapter shape consumed: `{ home, nodePath, nodeBinDir, run(cmd, args, opts),
    writeFile(path, text, { mode }), readFile(path), mkdirp(path), rm(path),
    exists(path), listVaultFiles(vaultDir), readVaultData(vaultDir),
    obsidianRunning() }`. `run` returns `{ status, stdout, stderr }` and must
    never receive a secret in argv.

- [ ] **Step 1: Write the failing tests** with an in-memory fake adapter

```js
function fakeAdapter(overrides = {}) {
  const calls = [];
  const files = new Map();
  return {
    calls, files,
    home: '/home/u', nodePath: '/opt/node/bin/node', nodeBinDir: '/opt/node/bin',
    run: (cmd, argv) => { calls.push([cmd, ...argv].join(' ')); return { status: 0, stdout: '', stderr: '' }; },
    writeFile: async (p, text, opts = {}) => files.set(p, { text, mode: opts.mode }),
    readFile: async (p) => files.get(p)?.text,
    mkdirp: async () => {},
    rm: async (p) => files.delete(p),
    exists: async (p) => files.has(p),
    listVaultFiles: async () => ['a.md'],
    readVaultData: async () => ({ liveSync: false }),
    obsidianRunning: () => false,
    ...overrides,
  };
}

test('writes 0600 settings and enables the unit', async () => {
  const adapter = fakeAdapter();
  const { steps } = await runSetup({ vaultDir: '/v', stateDir: '/s', tag: '1.0.50', skipPreflight: true, force: false }, adapter);
  assert.equal(adapter.files.get('/s/.livesync/settings.json').mode, 0o600);
  assert.ok(adapter.calls.includes('systemctl --user enable --now livesync-cli'));
  assert.ok(steps.length > 0);
});

test('refuses a second writer while the plugin syncs the same vault', async () => {
  const adapter = fakeAdapter({ readVaultData: async () => ({ liveSync: true }) });
  await assert.rejects(() => runSetup({ vaultDir: '/v', stateDir: '/s', tag: '1.0.50', skipPreflight: true }, adapter), /plugin|LiveSync/i);
});

test('aborts on foreign database files before enabling the unit', async () => {
  const adapter = fakeAdapter({
    run: (cmd, argv) => ({ status: 0, stdout: argv.includes('ls') ? 'foreign.md\t1\t0\t1-a\n' : '', stderr: '' }),
  });
  await assert.rejects(() => runSetup({ vaultDir: '/v', stateDir: '/s', tag: '1.0.50' }, adapter), /foreign|not in the vault/i);
});

test('uninstall removes state and never touches the vault', async () => {
  const adapter = fakeAdapter();
  await runUninstall({ vaultDir: '/v', stateDir: '/s' }, adapter);
  assert.ok(adapter.calls.some((c) => /systemctl --user disable --now livesync-cli/.test(c)));
  assert.equal(adapter.files.has('/s/.livesync/settings.json'), false);
  assert.equal(adapter.calls.some((c) => c.includes('/v/')), false);
});
```

- [ ] **Step 2: Run the tests and watch them fail.**

- [ ] **Step 3: Implement `runSetup` and `runUninstall`**

Both derive the fixed paths from `adapter.home`: payload
`<home>/.local/lib/livesync-cli` (`<home>/.local/lib/livesync-cli/dist/index.cjs`),
wrapper `<home>/.local/bin/livesync-cli`, unit
`<home>/.config/systemd/user/livesync-cli.service`.

`runSetup` order: (1) `readVaultData`; throw if `liveSync === true` unless
`args.force`; warn when `obsidianRunning()`. (2) `deriveDaemonSettings(data)`
→ settings. (3) install CLI if `!exists('<lib>/dist/index.cjs')`: clone at
`args.tag`, `npm install`, build the CLI workspace, stage a production payload
`npm install --omit=dev --prefix <lib>` + copy `dist`, write the wrapper, run
`<node> <lib>/dist/index.cjs --help`. (4) `mkdirp('<stateDir>/.livesync')`,
`writeFile` settings `{ mode: 0o600 }`. (5) preflight unless
`args.skipPreflight`: `livesync-cli <stateDir> sync`, then
`livesync-cli <stateDir> ls` → `compareFileSets(parseLs(out), await
listVaultFiles(vaultDir))`; throw a message naming the foreign paths when
`!ok`. (6) write the unit, `systemctl --user daemon-reload`,
`systemctl --user enable --now livesync-cli`, `loginctl enable-linger <user>`
(unless `--no-linger`). Never pass settings to `run`. `runUninstall` reverses:
`systemctl --user disable --now livesync-cli` (ignore non-zero), remove unit +
daemon-reload, `rm` the state dir, wrapper, and payload; print the reminder to
re-enable the plugin. Both are idempotent.

- [ ] **Step 4: Run the tests and confirm they pass** (16 tests).

- [ ] **Step 5: Commit**

```bash
git add scripts/setup-headless-client.mjs test/setup-headless-client.test.mjs
git commit -m "Install the headless client as a systemd user service"
```

---

### Task 6: Entry point, npm script, and docs

**Files:**
- Modify: `scripts/setup-headless-client.mjs` (adapter + `main`)
- Modify: `package.json` (`headless:setup` script)
- Create: `docs/headless-client.md`
- Modify: `README.md` (the "What this repository adds" table)

**Interfaces:**
- Produces: `main(argv = process.argv.slice(2), adapter = realAdapter()) =>
  Promise<number>` and `realAdapter()`; a `import.meta.url` main guard.

- [ ] **Step 1: Implement `realAdapter()` and `main`** — `realAdapter` maps the
  adapter methods to `node:fs/promises`, `node:child_process`, `os.userInfo()`,
  and `listVaultFiles` walking the vault excluding `.obsidian`, `.livesync`,
  `.git`, and any `*-livesync-v2*` path. `main` prints `--help`, runs
  `setupPlan` for `--print`, else `runSetup` / `runUninstall`; returns `0` on
  success and `1` after printing `error.message` (never a secret).

- [ ] **Step 2: Add `"headless:setup": "node scripts/setup-headless-client.mjs"`
  to `package.json`.**

- [ ] **Step 3: Verify the CLI surface**

Run: `node scripts/setup-headless-client.mjs --help` and
`npm run headless:setup -- --vault /tmp --print`
Expected: usage text; a plan that names the settings file, the systemd enable
line, and `loginctl enable-linger`, with nothing written.

- [ ] **Step 4: Write `docs/headless-client.md`** — what it does, the one-writer
  rule, `--print`/`--skip-preflight`/`--force`/`--uninstall`, where state lives,
  the linger note, the mise-Node note (re-run after a Node upgrade), and
  rollback. Add a README table row pointing at it.

- [ ] **Step 5: Run the repo checks**

Run: `npm run test:secrets && npm run check`
Expected: PASS, including the 16 new tests.

- [ ] **Step 6: Commit**

```bash
git add scripts/setup-headless-client.mjs package.json docs/headless-client.md README.md
git commit -m "Document the headless client setup script"
```

---

### Task 7: Apply on this machine and verify

Operational; no unit tests. Run only after Tasks 1–6 pass.

- [ ] **Step 1: Dry look.** `npm run headless:setup -- --vault
  /home/taxin/Documents/notes --print` — read the plan.
- [ ] **Step 2: Real setup.** `npm run headless:setup -- --vault
  /home/taxin/Documents/notes`. Expected: preflight reports the daemon DB as a
  subset of the vault (~299 files); the service enables and stays active.
- [ ] **Step 3: Confirm the unit.** `systemctl --user status livesync-cli`
  active; `systemctl --user is-enabled livesync-cli` → `enabled`;
  `loginctl show-user taxin -p Linger --value` → `yes`.
- [ ] **Step 4: Prove always-on sync.** With Obsidian closed, write a throwaway
  file into the vault from a shell; poll the Worker's `/vault` `update_seq` and
  confirm it rises within ~30s; delete it and confirm the deletion syncs.
  Remove the throwaway file.
- [ ] **Step 5: One writer.** Turn **off** LiveSync in the PC's Obsidian plugin
  for `notes`; confirm the daemon keeps the vault at the server head. Phone is
  unchanged.
- [ ] **Step 6: Report** the seq before/after, the file counts, and the
  rollback command (`npm run headless:setup -- --uninstall --vault
  /home/taxin/Documents/notes`).
