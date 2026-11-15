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
