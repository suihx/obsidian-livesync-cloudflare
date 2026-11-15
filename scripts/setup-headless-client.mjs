import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import {
  configPassphrase,
  decryptValue,
  isEncryptedBlob,
  parseRemote,
} from './livesync-config.mjs';
import { flagValue } from './livesync-cli.mjs';

const CUSTOM_PASSPHRASE_HINT =
  "the vault's LiveSync secrets could not be decrypted — it uses a custom config passphrase; create a Setup URI in the plugin and import that instead";

/**
 * Turns a vault's plugin `data.json` into headless-CLI settings with the
 * secrets in plaintext. The plugin stores those secrets under a fixed default
 * config passphrase, so they can be recovered without Obsidian and without
 * asking the operator for anything.
 */
export async function deriveDaemonSettings(data, { decrypt = decryptValue } = {}) {
  if (!isEncryptedBlob(data?.encryptedPassphrase)) {
    throw new Error('this vault has no LiveSync configuration');
  }
  const config = configPassphrase(data);
  const open = async (value) => {
    try {
      return await decrypt(value, config);
    } catch {
      throw new Error(CUSTOM_PASSPHRASE_HINT);
    }
  };

  const e2eePassphrase = await open(data.encryptedPassphrase);
  const idDerivationKey = isEncryptedBlob(data.encryptedIdDerivationKey)
    ? await open(data.encryptedIdDerivationKey)
    : '';
  const connection = await resolveConnection(data, open);

  const settings = { ...data };
  settings.couchDB_URI = `https://${connection.host}`;
  settings.couchDB_USER = connection.user;
  settings.couchDB_PASSWORD = connection.password;
  settings.couchDB_DBNAME = connection.database;
  settings.passphrase = e2eePassphrase;
  settings.idDerivationKey = idDerivationKey;
  settings.encrypt = true;
  settings.liveSync = true;
  settings.isConfigured = true;
  settings.usePluginSync = false;
  settings.configPassphraseStore = '';
  settings.encryptedPassphrase = '';
  settings.encryptedIdDerivationKey = '';
  settings.encryptedCouchDBConnection = '';
  settings.remoteConfigurations = {};
  settings.activeConfigurationId = '';

  return { settings, connectionSource: connection.source };
}

function databaseFromRemote(parts) {
  const named = new URLSearchParams(parts.search ?? '').get('db');
  return named || (parts.pathname ?? '').replace(/^\/+|\/+$/g, '') || 'vault';
}

async function resolveConnection(data, open) {
  const activeId = data.activeConfigurationId;
  const entry = activeId ? data.remoteConfigurations?.[activeId] : undefined;
  if (entry && typeof entry.uri === 'string') {
    let uri;
    try {
      uri = isEncryptedBlob(entry.uri) ? await open(entry.uri) : entry.uri;
    } catch {
      uri = '';
    }
    if (uri.startsWith('sls+')) {
      const parts = parseRemote(uri);
      return {
        host: parts.host,
        user: parts.user,
        password: parts.password,
        database: databaseFromRemote(parts),
        source: 'remoteConfigurations',
      };
    }
  }

  if (isEncryptedBlob(data.encryptedCouchDBConnection)) {
    const legacy = JSON.parse(await open(data.encryptedCouchDBConnection));
    if (legacy && typeof legacy.couchDB_URI === 'string') {
      return {
        host: new URL(legacy.couchDB_URI).host,
        user: legacy.couchDB_USER ?? '',
        password: legacy.couchDB_PASSWORD ?? '',
        database: legacy.couchDB_DBNAME || 'vault',
        source: 'legacy',
      };
    }
  }

  throw new Error('this vault has no usable LiveSync remote connection');
}

export function resolveStateDir(vaultDir, { dataHome } = {}) {
  const root = dataHome ?? (process.env.XDG_DATA_HOME || join(homedir(), '.local', 'share'));
  return join(root, 'livesync-cli', basename(vaultDir));
}

export function renderWrapper(nodePath, cliJs) {
  return `#!/usr/bin/env bash\nexec "${nodePath}" "${cliJs}" "$@"\n`;
}

export function renderUnit({ bin, stateDir, vaultDir, nodeBinDir }) {
  return `[Unit]
Description=Self-hosted LiveSync CLI daemon (${basename(vaultDir)})
After=network-online.target
Wants=network-online.target

[Service]
Type=exec
ExecStart=${bin} ${stateDir} --vault ${vaultDir}
Restart=on-failure
RestartSec=10
TimeoutStartSec=300
StandardOutput=journal
StandardError=journal
LimitNOFILE=65536
Environment=PATH=${nodeBinDir}:/usr/local/bin:/usr/bin:/bin

[Install]
WantedBy=default.target
`;
}

export function parseLs(stdout) {
  return String(stdout)
    .split('\n')
    .map((line) => line.split('\t')[0].trim())
    .filter((line) => line.length > 0);
}

const normalizePath = (value) => value.replace(/^\.\//, '');

export function compareFileSets(dbPaths, vaultPaths) {
  const vault = new Set(vaultPaths.map(normalizePath));
  const database = new Set(dbPaths.map(normalizePath));
  const foreign = [...database].filter((path) => !vault.has(path)).sort();
  const missing = [...vault].filter((path) => !database.has(path)).sort();
  return { ok: foreign.length === 0, foreign, missing };
}

export const DEFAULT_TAG = '1.0.50';

export function parseArgs(argv) {
  const args = {
    vaultDir: '',
    tag: DEFAULT_TAG,
    uninstall: false,
    skipPreflight: false,
    force: false,
    print: false,
    noLinger: false,
    help: false,
  };
  for (let index = 0; index < argv.length; index++) {
    const flag = argv[index];
    if (flag === '--vault') { args.vaultDir = flagValue(argv, index, flag); index++; }
    else if (flag === '--tag') { args.tag = flagValue(argv, index, flag); index++; }
    else if (flag === '--uninstall') args.uninstall = true;
    else if (flag === '--skip-preflight') args.skipPreflight = true;
    else if (flag === '--force') args.force = true;
    else if (flag === '--print') args.print = true;
    else if (flag === '--no-linger') args.noLinger = true;
    else if (flag === '--help' || flag === '-h') args.help = true;
    else throw new Error(`unknown argument: ${flag}`);
  }
  return args;
}

export function setupPlan({ vaultDir, stateDir, tag, connectionSource }) {
  return [
    `Derive daemon settings from ${vaultDir} (connection from ${connectionSource}).`,
    `Install the headless CLI at tag ${tag} if it is not already present.`,
    `Write daemon settings to ${stateDir}/.livesync/settings.json (mode 0600).`,
    'Preflight: sync the daemon database, then compare its files with the vault.',
    'Write the livesync-cli systemd user unit and run systemctl --user daemon-reload.',
    'systemctl --user enable --now livesync-cli',
    'loginctl enable-linger (keeps the daemon running without an active login).',
  ];
}

const CLI_GIT_URL = 'https://github.com/vrtmrz/obsidian-livesync';

function installPaths(adapter) {
  const home = adapter.home;
  return {
    srcDir: join(home, '.local', 'share', 'src', 'obsidian-livesync'),
    libDir: join(home, '.local', 'lib', 'livesync-cli'),
    libJs: join(home, '.local', 'lib', 'livesync-cli', 'dist', 'index.cjs'),
    binPath: join(home, '.local', 'bin', 'livesync-cli'),
    unitPath: join(home, '.config', 'systemd', 'user', 'livesync-cli.service'),
  };
}

async function installCli(args, adapter, paths, steps) {
  if (await adapter.exists(paths.libJs)) {
    steps.push('The headless CLI is already installed.');
    return;
  }
  const cliDir = join(paths.srcDir, 'src', 'apps', 'cli');
  await adapter.mkdirp(paths.libDir);
  await adapter.run('git', ['clone', '--depth', '1', '--branch', args.tag, CLI_GIT_URL, paths.srcDir]);
  await adapter.run('npm', ['install', '--no-audit', '--no-fund'], { cwd: paths.srcDir });
  await adapter.run('npm', ['run', 'build', '-w', 'self-hosted-livesync-cli'], { cwd: paths.srcDir });
  await adapter.run('rm', ['-rf', join(paths.libDir, 'dist')]);
  await adapter.run('cp', ['-R', join(cliDir, 'dist'), join(paths.libDir, 'dist')]);
  await adapter.run('cp', [join(cliDir, 'package.json'), join(paths.libDir, 'package.json')]);
  await adapter.run('npm', ['install', '--omit=dev', '--no-audit', '--no-fund', '--prefix', paths.libDir]);
  const check = await adapter.run(adapter.nodePath, [paths.libJs, '--help']);
  if (check.status !== 0) throw new Error('the installed headless CLI failed its start-up check');
  steps.push(`Installed the headless CLI at tag ${args.tag}.`);
}

export async function runSetup(args, adapter) {
  const stateDir = args.stateDir ?? resolveStateDir(args.vaultDir, { dataHome: adapter.dataHome });
  const paths = installPaths(adapter);
  const steps = [];

  const data = await adapter.readVaultData(args.vaultDir);
  if (data?.liveSync === true && !args.force) {
    throw new Error("the vault's Obsidian plugin still has LiveSync enabled - turn it off first (or pass --force) so only one client writes this vault");
  }
  if (adapter.obsidianRunning()) {
    steps.push('Warning: Obsidian is running; close it so the plugin does not write the vault alongside the daemon.');
  }

  const derive = adapter.deriveSettings ?? deriveDaemonSettings;
  const { settings } = await derive(data);

  await installCli(args, adapter, paths, steps);
  await adapter.writeFile(paths.binPath, renderWrapper(adapter.nodePath, paths.libJs), { mode: 0o755 });

  const settingsPath = join(stateDir, '.livesync', 'settings.json');
  await adapter.mkdirp(join(stateDir, '.livesync'));
  await adapter.writeFile(settingsPath, `${JSON.stringify(settings, null, 2)}\n`, { mode: 0o600 });
  steps.push(`Wrote daemon settings to ${settingsPath}.`);

  if (!args.skipPreflight) {
    await adapter.run(paths.binPath, [stateDir, 'sync']);
    const listed = await adapter.run(paths.binPath, [stateDir, 'ls']);
    const report = compareFileSets(parseLs(listed.stdout), await adapter.listVaultFiles(args.vaultDir));
    if (!report.ok) {
      throw new Error(`the daemon database holds ${report.foreign.length} file(s) that are not in the vault (e.g. ${report.foreign.slice(0, 3).join(', ')}); refusing to start`);
    }
    steps.push('Preflight passed: the daemon database is a subset of the vault.');
  }

  await adapter.mkdirp(dirname(paths.unitPath));
  await adapter.writeFile(
    paths.unitPath,
    renderUnit({ bin: paths.binPath, stateDir, vaultDir: args.vaultDir, nodeBinDir: adapter.nodeBinDir }),
    { mode: 0o644 },
  );
  await adapter.run('systemctl', ['--user', 'daemon-reload']);
  await adapter.run('systemctl', ['--user', 'enable', '--now', 'livesync-cli']);
  steps.push('Enabled the livesync-cli systemd user service.');

  if (!args.noLinger) {
    await adapter.run('loginctl', ['enable-linger', adapter.user]);
    steps.push('Enabled linger so the daemon runs without an active login.');
  }

  return { changed: true, steps };
}

export async function runUninstall(args, adapter) {
  const stateDir = args.stateDir ?? resolveStateDir(args.vaultDir, { dataHome: adapter.dataHome });
  const paths = installPaths(adapter);
  await adapter.run('systemctl', ['--user', 'disable', '--now', 'livesync-cli']);
  await adapter.rm(paths.unitPath);
  await adapter.run('systemctl', ['--user', 'daemon-reload']);
  await adapter.rm(stateDir);
  await adapter.rm(paths.binPath);
  await adapter.rm(paths.libDir);
  return { changed: true };
}
