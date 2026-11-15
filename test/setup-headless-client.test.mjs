import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import {
  DEFAULT_TAG,
  compareFileSets,
  deriveDaemonSettings,
  parseArgs,
  parseLs,
  renderUnit,
  renderWrapper,
  resolveStateDir,
  setupPlan,
} from '../scripts/setup-headless-client.mjs';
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
