// Contract §2.3: operational test isolation via Docker (--network none); local dev may use Node permission model.
import { spawnSync } from 'node:child_process';
import { dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const TOOL_DIR = fileURLToPath(new URL('.', import.meta.url));
const ISOLATED = fileURLToPath(new URL('./isolated-test.mjs', import.meta.url));
const ISOLATION_GUARD = pathToFileURL(fileURLToPath(new URL('./isolation-guard.mjs', import.meta.url))).href;

/** node:20-bookworm-slim (digest-pinned; amd64 manifest verified 2027-01-01). Body 28e454e used stale digest; soak 6101b62 added tmpfs uid/mode. */
export const DEFAULT_DOCKER_IMAGE = process.env.APC_TEST_DOCKER_NODE_IMAGE
  ?? 'node:20-bookworm-slim@sha256:3d0f05455dea2c82e2f76e7e2543964c30f6b7d673fc1a83286736d44fe4c41c';

function mode(env) {
  const raw = env.APC_TEST_ISOLATION_MODE ?? env.APC_TEST_ISOLATION ?? 'auto';
  return typeof raw === 'string' && raw.length ? raw : 'auto';
}

export function dockerOk() {
  if (process.platform === 'win32') return false;
  const r = spawnSync('docker', ['version'], { encoding: 'utf8', timeout: 15_000, stdio: 'ignore' });
  return r.status === 0 && !r.error;
}

function supportsPermission() {
  const r = spawnSync(process.execPath, ['--permission', '-e', 'process.exit(0)'], { encoding: 'utf8', timeout: 10_000 });
  return r.status === 0 && !r.error;
}

function minimalEnv() {
  return Object.fromEntries(['PATH'].filter(name => process.env[name]).map(name => [name, process.env[name]]));
}

/** Soak probe flags only; never pass room tokens or OIDC material into the container. */
const SOAK_CONTAINER_ENV_ALLOWLIST = ['APC_SOAK_PROBE_EMPTY_WORK'];

function soakProbeEnv(env) {
  const out = {};
  for (const key of SOAK_CONTAINER_ENV_ALLOWLIST) {
    if (env[key] !== undefined && env[key] !== '') out[key] = String(env[key]);
  }
  return out;
}

function operationalDockerRequired(env) {
  const chosen = mode(env);
  return chosen === 'docker'
    || (chosen === 'auto' && process.env.GITHUB_ACTIONS === 'true' && process.platform === 'linux');
}

/** Fail-closed before hub OIDC redeem consumes the grant (contract §2.3). */
export function assertDockerBeforeHubRedeem(env = process.env) {
  if (!operationalDockerRequired(env)) return;
  if (!dockerOk()) {
    const err = new Error('isolation_unavailable');
    err.code = 'isolation_unavailable';
    throw err;
  }
}

function spawnPermission({ dir, payload, timeout }) {
  const childEnv = minimalEnv();
  childEnv.APC_ISOLATION_ROOT = dir;
  const nodeRoot = dirname(process.execPath);
  const args = [
    '--permission',
    `--allow-fs-read=${dir}`,
    `--allow-fs-read=${TOOL_DIR}`,
    `--allow-fs-read=${nodeRoot}`,
    `--allow-fs-write=${dir}`,
    '--allow-child-process',
    '--import', ISOLATION_GUARD,
    ISOLATED,
    dir
  ];
  return spawnSync(process.execPath, args, {
    cwd: dir,
    env: childEnv,
    input: payload,
    encoding: 'utf8',
    stdio: ['pipe', 'pipe', 'pipe'],
    timeout: timeout + 5000,
    killSignal: 'SIGKILL',
    maxBuffer: 4_000_000
  });
}

/** Docker path: tools bundle ro-mounted; /work is container tmpfs (compatible with --user node). */
function spawnDockerNone({ dir, payload, timeout, probeEnv = {} }) {
  void dir;
  const image = DEFAULT_DOCKER_IMAGE;
  const probeFlags = [];
  for (const [key, value] of Object.entries(probeEnv)) {
    probeFlags.push('-e', `${key}=${value}`);
  }
  return spawnSync('docker', [
    'run', '--rm',
    '--network', 'none',
    '--read-only',
    '--tmpfs', '/tmp:rw,noexec,nosuid,size=64m',
    '--tmpfs', '/work:rw,noexec,nosuid,size=128m,uid=1000,gid=1000,mode=0777',
    '--user', 'node',
    '--security-opt', 'no-new-privileges:true',
    '--cap-drop', 'ALL',
    '-v', `${TOOL_DIR}:/opt/apc/tools:ro`,
    '-e', 'HOME=/tmp',
    ...probeFlags,
    '-w', '/work',
    '-i',
    image,
    'node', '/opt/apc/tools/isolated-test.mjs', '/work'
  ], {
    env: minimalEnv(),
    input: payload,
    encoding: 'utf8',
    stdio: ['pipe', 'pipe', 'pipe'],
    timeout: timeout + 30_000,
    killSignal: 'SIGKILL',
    maxBuffer: 4_000_000
  });
}

/** @returns {import('node:child_process').SpawnSyncReturns<string>} */
export function spawnIsolatedTest({ dir, payload, env = process.env, timeout = 60_000 }) {
  const chosen = mode(env);
  if (chosen === 'subprocess') {
    const childEnv = { ...minimalEnv(), ...soakProbeEnv(env) };
    childEnv.APC_ISOLATION_ROOT = dir;
    return spawnSync(process.execPath, [ISOLATED, dir], {
      cwd: dir,
      env: childEnv,
      input: payload,
      encoding: 'utf8',
      stdio: ['pipe', 'pipe', 'pipe'],
      timeout: timeout + 5000,
      killSignal: 'SIGKILL',
      maxBuffer: 4_000_000
    });
  }
  if (chosen === 'docker' || (chosen === 'auto' && operationalDockerRequired(env))) {
    if (!dockerOk()) return { status: 127, stdout: '', stderr: 'isolation_unavailable', error: new Error('isolation_unavailable') };
    return spawnDockerNone({ dir, payload, timeout, probeEnv: soakProbeEnv(env) });
  }
  if (chosen === 'permission') {
    if (!supportsPermission()) return { status: 127, stdout: '', stderr: 'permission_unavailable', error: new Error('permission_unavailable') };
    return spawnPermission({ dir, payload, timeout });
  }
  if (chosen === 'auto' && dockerOk()) return spawnDockerNone({ dir, payload, timeout, probeEnv: soakProbeEnv(env) });
  if (supportsPermission()) return spawnPermission({ dir, payload, timeout });
  return { status: 127, stdout: '', stderr: 'isolation_unavailable', error: new Error('isolation_unavailable') };
}

export function needIsolation(child) {
  if (child.status === 127 && (child.stderr?.includes('isolation_unavailable') || child.error?.message === 'isolation_unavailable')) {
    const err = new Error('isolation_unavailable');
    err.code = 'isolation_unavailable';
    throw err;
  }
  if (child.status === 127 && child.stderr?.includes('docker_unavailable')) {
    const err = new Error('isolation_unavailable');
    err.code = 'isolation_unavailable';
    throw err;
  }
}