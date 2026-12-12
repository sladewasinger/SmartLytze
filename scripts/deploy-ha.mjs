import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const REMOTE_DIR = '/local_apps/smartlytze';

function loadDotEnv(envPath) {
  const result = {};
  if (!fs.existsSync(envPath)) return result;
  const raw = fs.readFileSync(envPath, 'utf8');
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim();
    let val = trimmed.slice(eq + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1);
    }
    result[key] = val;
  }
  return result;
}

function parseArgs(argv, dotEnv) {
  const opts = {
    host: process.env.HA_HOST || dotEnv.HA_HOST || 'root@homeassistant.local',
    port: process.env.HA_SSH_PORT || dotEnv.HA_SSH_PORT || '22',
    slug: process.env.HA_APP_SLUG || dotEnv.HA_APP_SLUG || 'local_smartlytze',
    restart: true,
    logs: false,
    dryRun: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--host' && argv[i + 1]) {
      opts.host = argv[++i];
    } else if (arg.startsWith('--host=')) {
      opts.host = arg.slice('--host='.length);
    } else if (arg === '--port' && argv[i + 1]) {
      opts.port = argv[++i];
    } else if (arg.startsWith('--port=')) {
      opts.port = arg.slice('--port='.length);
    } else if (arg === '--slug' && argv[i + 1]) {
      opts.slug = argv[++i];
    } else if (arg.startsWith('--slug=')) {
      opts.slug = arg.slice('--slug='.length);
    } else if (arg === '--no-restart') {
      opts.restart = false;
    } else if (arg === '--logs') {
      opts.logs = true;
    } else if (arg === '--dry-run') {
      opts.dryRun = true;
    } else if (arg === '--help' || arg === '-h') {
      console.log(
        [
          'Usage: npm run deploy:ha -- [options]',
          '',
          'Options:',
          '  --host <user@host>  SSH target (default: HA_HOST or root@homeassistant.local)',
          '  --port <port>       SSH port (default: HA_SSH_PORT or 22)',
          '  --slug <slug>       Home Assistant local app slug (default: local_smartlytze)',
          '  --no-restart        Rebuild without restarting after build',
          '  --logs              Tail app logs after rebuild/restart',
          '  --dry-run           Validate local files & print commands without SSH',
        ].join('\n'),
      );
      process.exit(0);
    }
  }
  return opts;
}

function runProcess(cmd, args, cwd = ROOT) {
  return new Promise((resolve, reject) => {
    const proc = spawn(cmd, args, { cwd, stdio: 'inherit' });
    proc.on('error', reject);
    proc.on('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`${cmd} ${args.join(' ')} exited with code ${code}`));
    });
  });
}

function streamTarOverSsh(tarArgs, sshArgs) {
  return new Promise((resolve, reject) => {
    const tarProc = spawn('tar', tarArgs, { cwd: ROOT, stdio: ['ignore', 'pipe', 'inherit'] });
    const sshProc = spawn('ssh', sshArgs, { cwd: ROOT, stdio: ['pipe', 'inherit', 'inherit'] });

    let settled = false;
    const fail = (err) => {
      if (settled) return;
      settled = true;
      tarProc.kill();
      sshProc.kill();
      reject(err);
    };

    tarProc.on('error', fail);
    sshProc.on('error', fail);
    tarProc.stdout.pipe(sshProc.stdin);

    let tarCode = null;
    let sshCode = null;
    const maybeDone = () => {
      if (tarCode === null || sshCode === null || settled) return;
      settled = true;
      if (tarCode !== 0) reject(new Error(`tar exited with code ${tarCode}`));
      else if (sshCode !== 0) reject(new Error(`ssh tar extract exited with code ${sshCode}`));
      else resolve();
    };

    tarProc.on('close', (code) => {
      tarCode = code ?? 1;
      maybeDone();
    });
    sshProc.on('close', (code) => {
      sshCode = code ?? 1;
      maybeDone();
    });
  });
}

function buildLocalConfigYaml(rawYaml) {
  const lines = rawYaml.split(/\r?\n/);
  const filtered = lines.filter((line) => !/^\s*image\s*:/.test(line));
  return filtered.join('\n');
}

async function main() {
  const dotEnv = loadDotEnv(path.join(ROOT, '.env'));
  const opts = parseArgs(process.argv.slice(2), dotEnv);

  const rootFiles = [
    'package.json',
    'package-lock.json',
    'tsconfig.base.json',
    '.dockerignore',
    'ha-addon/Dockerfile',
  ];
  const streamPaths = [
    'apps',
    'packages',
    'configs',
    'docker/entrypoint.sh',
    'ha-addon/run.sh',
    'services/vision',
  ];
  const configPath = path.join(ROOT, 'ha-addon', 'config.yaml');

  for (const rel of [...rootFiles, ...streamPaths, 'ha-addon/config.yaml']) {
    if (!fs.existsSync(path.join(ROOT, rel))) {
      throw new Error(`Required path missing: ${rel}`);
    }
  }

  const rawConfig = fs.readFileSync(configPath, 'utf8');
  const localConfig = buildLocalConfigYaml(rawConfig);
  const hadImageField = /^\s*image\s*:/m.test(rawConfig);
  const stillHasImageField = /^\s*image\s*:/m.test(localConfig);
  if (stillHasImageField) {
    throw new Error('Failed to strip image: line from local config.yaml');
  }

  const sshPortArgs = opts.port !== '22' ? ['-p', opts.port] : [];
  const scpPortArgs = opts.port !== '22' ? ['-P', opts.port] : [];
  const tarArgs = [
    '-cf',
    '-',
    '--exclude=node_modules',
    '--exclude=.venv',
    '--exclude=__pycache__',
    '--exclude=dist',
    '--exclude=*.tsbuildinfo',
    ...streamPaths,
  ];
  const remoteRebuildCmd = opts.restart
    ? `ha store reload && ha apps rebuild ${opts.slug} && ha apps restart ${opts.slug}`
    : `ha store reload && ha apps rebuild ${opts.slug}`;

  if (opts.dryRun) {
    console.log('[dry-run] Target host:', opts.host, `(port ${opts.port})`);
    console.log('[dry-run] Remote dir:', REMOTE_DIR);
    console.log('[dry-run] App slug:', opts.slug);
    console.log(
      `[dry-run] ha-addon/config.yaml image: stripped for local build = ${hadImageField && !stillHasImageField}`,
    );
    console.log('[dry-run] Root files:', [...rootFiles, 'config.yaml (stripped)'].join(', '));
    console.log('[dry-run] Streamed paths:', streamPaths.join(', '));
    console.log('[dry-run] Commands:');
    console.log(`  1. ssh ${[...sshPortArgs, opts.host, `mkdir -p ${REMOTE_DIR}/services/vision ${REMOTE_DIR}/docker ${REMOTE_DIR}/ha-addon`].join(' ')}`);
    console.log(`  2. scp ${[...scpPortArgs, ...rootFiles, `${opts.host}:${REMOTE_DIR}/`].join(' ')}`);
    console.log(`  3. scp ${[...scpPortArgs, '<temp>/config.yaml', `${opts.host}:${REMOTE_DIR}/config.yaml`].join(' ')}`);
    console.log(`  4. tar ${tarArgs.join(' ')} | ssh ${[...sshPortArgs, opts.host, `tar -xf - -C ${REMOTE_DIR}`].join(' ')}`);
    console.log(`  5. ssh ${[...sshPortArgs, opts.host, remoteRebuildCmd].join(' ')}`);
    if (opts.logs) {
      console.log(`  6. ssh ${[...sshPortArgs, opts.host, `ha apps logs ${opts.slug}`].join(' ')}`);
    }
    return;
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'smartlytze-deploy-'));
  const tmpConfig = path.join(tmpDir, 'config.yaml');
  try {
    fs.writeFileSync(tmpConfig, localConfig, 'utf8');

    console.log(`Preparing ${REMOTE_DIR} on ${opts.host}...`);
    await runProcess('ssh', [
      ...sshPortArgs,
      opts.host,
      `mkdir -p ${REMOTE_DIR}/services/vision ${REMOTE_DIR}/docker ${REMOTE_DIR}/ha-addon`,
    ]);

    console.log('Copying root build files & stripped config.yaml...');
    await runProcess('scp', [...scpPortArgs, ...rootFiles, `${opts.host}:${REMOTE_DIR}/`]);
    await runProcess('scp', [...scpPortArgs, tmpConfig, `${opts.host}:${REMOTE_DIR}/config.yaml`]);

    console.log('Streaming source directories via binary tar pipe...');
    await streamTarOverSsh(tarArgs, [...sshPortArgs, opts.host, `tar -xf - -C ${REMOTE_DIR}`]);

    console.log(`Rebuilding ${opts.slug} on Home Assistant...`);
    await runProcess('ssh', [...sshPortArgs, opts.host, remoteRebuildCmd]);

    if (opts.logs) {
      console.log(`Streaming logs for ${opts.slug}...`);
      await runProcess('ssh', [...sshPortArgs, opts.host, `ha apps logs ${opts.slug}`]);
    }

    console.log('Home Assistant local app deployment complete.');
  } finally {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // ignore temp cleanup error
    }
  }
}

main().catch((err) => {
  console.error('deploy:ha failed:', err instanceof Error ? err.message : String(err));
  process.exit(1);
});
