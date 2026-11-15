import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import {
  DEFAULT_TAG,
  compareFileSets,
  deriveDaemonSettings,
  main,
  parseArgs,
  parseLs,
  renderUnit,
  renderWrapper,
  resolveStateDir,
  runSetup,
  runUninstall,
  setupPlan,
} from '../scripts/setup-headless-client.mjs';
import { makeVault } from './helpers/vault-fixture.mjs';

const dataOf = async (vault) => JSON.parse(await readFile(vault.dataPath, 'utf8'));

test('derives daemon settings that keep the vault encrypted secrets', async () => {
  const vault = await makeVault();
  const data = await dataOf(vault);
  const { settings, connectionSource } = await deriveDaemonSettings(data);
  assert.equal(connectionSource, 'remoteConfigurations');
  // A version-1 identity is derived by the CLI decrypting this blob itself, so
  // it must be preserved, not replaced with a plaintext key.
  assert.equal(settings.encryptedIdDerivationKey, data.encryptedIdDerivationKey);
  assert.equal(settings.encryptedPassphrase, data.encryptedPassphrase);
  assert.equal(settings.configPassphraseStore, '');
  assert.equal(settings.passphrase, '');
  assert.equal(settings.idDerivationKey, '');
  assert.equal(settings.liveSync, true);
  assert.equal(settings.isConfigured, true);
  assert.equal(settings.usePluginSync, false);
});

test('keeps the legacy connection and reports it as the source', async () => {
  const vault = await makeVault({ activeConfigurationId: '' });
  const data = await dataOf(vault);
  const { settings, connectionSource } = await deriveDaemonSettings(data);
  assert.equal(connectionSource, 'legacy');
  assert.equal(settings.encryptedCouchDBConnection, data.encryptedCouchDBConnection);
  assert.equal(settings.liveSync, true);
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

test('state dir lives under the data home and is named for the vault', () => {
  assert.equal(resolveStateDir('/v/notes', { dataHome: '/data' }), '/data/livesync-cli/notes');
});

test('the wrapper pins an absolute node path', () => {
  const wrapper = renderWrapper('/opt/node/bin/node', '/lib/dist/index.cjs');
  assert.match(wrapper, /exec "\/opt\/node\/bin\/node" "\/lib\/dist\/index\.cjs" "\$@"/);
});

test('the unit runs the wrapper against the state dir and vault', () => {
  const unit = renderUnit({
    bin: '/home/u/.local/bin/livesync-cli',
    stateDir: '/home/u/.local/share/livesync-cli/notes',
    vaultDir: '/home/u/Documents/notes',
    nodeBinDir: '/opt/node/bin',
  });
  assert.match(
    unit,
    /ExecStart=\/home\/u\/\.local\/bin\/livesync-cli \/home\/u\/\.local\/share\/livesync-cli\/notes --vault \/home\/u\/Documents\/notes/,
  );
  assert.match(unit, /Restart=on-failure/);
  assert.match(unit, /Environment=PATH=\/opt\/node\/bin:/);
  assert.match(unit, /WantedBy=default.target/);
});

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

test('parses the vault flag and defaults', () => {
  const args = parseArgs(['--vault', '/v']);
  assert.equal(args.vaultDir, '/v');
  assert.equal(args.tag, DEFAULT_TAG);
  assert.equal(args.uninstall, false);
  assert.throws(() => parseArgs(['--nope']), /unknown argument/);
});

test('the plan names every side effect without performing one', () => {
  const steps = setupPlan({ vaultDir: '/v', stateDir: '/s', tag: '1.0.50', connectionSource: 'legacy' });
  assert.ok(steps.some((step) => /settings\.json/.test(step)));
  assert.ok(steps.some((step) => /systemctl --user enable --now livesync-cli/.test(step)));
  assert.ok(steps.some((step) => /loginctl enable-linger/.test(step)));
});

function fakeAdapter(overrides = {}) {
  const calls = [];
  const files = new Map();
  return {
    calls,
    files,
    home: '/home/u',
    nodePath: '/opt/node/bin/node',
    nodeBinDir: '/opt/node/bin',
    user: 'u',
    run: (cmd, argv) => { calls.push([cmd, ...argv].join(' ')); return { status: 0, stdout: '', stderr: '' }; },
    writeFile: async (path, text, options = {}) => { files.set(path, { text, mode: options.mode }); },
    readFile: async (path) => files.get(path)?.text,
    mkdirp: async () => {},
    rm: async (path) => {
      files.delete(path);
      for (const key of [...files.keys()]) if (key.startsWith(`${path}/`)) files.delete(key);
    },
    exists: async (path) => files.has(path),
    listVaultFiles: async () => ['a.md'],
    readVaultData: async () => ({ liveSync: false }),
    deriveSettings: async () => ({ settings: { liveSync: true, isConfigured: true }, connectionSource: 'legacy' }),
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
  await assert.rejects(
    () => runSetup({ vaultDir: '/v', stateDir: '/s', tag: '1.0.50', skipPreflight: true }, adapter),
    /plugin|LiveSync/i,
  );
});

test('aborts on foreign database files before enabling the unit', async () => {
  const adapter = fakeAdapter({
    run: (cmd, argv) => ({ status: 0, stdout: argv.includes('ls') ? 'foreign.md\t1\t0\t1-a\n' : '', stderr: '' }),
  });
  await assert.rejects(() => runSetup({ vaultDir: '/v', stateDir: '/s', tag: '1.0.50' }, adapter), /foreign|not in the vault/i);
  assert.equal(adapter.calls.some((call) => call.includes('enable --now')), false);
});

test('uninstall removes state and never touches the vault', async () => {
  const adapter = fakeAdapter();
  adapter.files.set('/s/.livesync/settings.json', { text: '{}', mode: 0o600 });
  await runUninstall({ vaultDir: '/v', stateDir: '/s' }, adapter);
  assert.ok(adapter.calls.some((call) => /systemctl --user disable --now livesync-cli/.test(call)));
  assert.equal(adapter.files.has('/s/.livesync/settings.json'), false);
  assert.equal(adapter.calls.some((call) => call.includes('/v/')), false);
});

function captureIo() {
  const out = [];
  const err = [];
  return { out, err, io: { log: (line) => out.push(line), error: (line) => err.push(line) } };
}

test('main prints usage for --help and changes nothing', async () => {
  const adapter = fakeAdapter();
  const { io, out } = captureIo();
  const code = await main(['--help'], adapter, io);
  assert.equal(code, 0);
  assert.match(out.join('\n'), /--vault/);
  assert.equal(adapter.calls.length, 0);
});

test('main requires a vault', async () => {
  const { io, err } = captureIo();
  const code = await main([], fakeAdapter(), io);
  assert.equal(code, 1);
  assert.match(err.join('\n'), /--vault/);
});

test('main with --print prints the plan without side effects', async () => {
  const adapter = fakeAdapter();
  const { io, out } = captureIo();
  const code = await main(['--vault', '/v', '--print'], adapter, io);
  assert.equal(code, 0);
  assert.match(out.join('\n'), /settings\.json/);
  assert.equal(adapter.calls.length, 0);
});

test('main runs setup and reports success', async () => {
  const adapter = fakeAdapter();
  const { io } = captureIo();
  const code = await main(['--vault', '/v'], adapter, io);
  assert.equal(code, 0);
  assert.ok(adapter.calls.includes('systemctl --user enable --now livesync-cli'));
});

test('main reports a failure without leaking a secret', async () => {
  const adapter = fakeAdapter({ readVaultData: async () => ({ liveSync: true }) });
  const { io, err } = captureIo();
  const code = await main(['--vault', '/v'], adapter, io);
  assert.equal(code, 1);
  assert.match(err.join('\n'), /LiveSync/);
});

test('fails the preflight when the sync command exits non-zero', async () => {
  const adapter = fakeAdapter();
  adapter.run = (cmd, argv) => {
    adapter.calls.push([cmd, ...argv].join(' '));
    return { status: argv.includes('sync') ? 1 : 0, stdout: '', stderr: 'boom' };
  };
  await assert.rejects(
    () => runSetup({ vaultDir: '/v', stateDir: '/s', tag: '1.0.50', force: false }, adapter),
    /sync|preflight|reach/i,
  );
  assert.equal(adapter.calls.some((call) => call.includes('enable --now')), false);
});

test('fails the preflight when the ls command exits non-zero', async () => {
  const adapter = fakeAdapter();
  adapter.run = (cmd, argv) => {
    adapter.calls.push([cmd, ...argv].join(' '));
    return { status: argv.includes('ls') ? 1 : 0, stdout: '', stderr: 'boom' };
  };
  await assert.rejects(
    () => runSetup({ vaultDir: '/v', stateDir: '/s', tag: '1.0.50', force: false }, adapter),
    /ls|preflight|list/i,
  );
  assert.equal(adapter.calls.some((call) => call.includes('enable --now')), false);
});
