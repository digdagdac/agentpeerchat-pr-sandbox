// Docker soak probes extracted for run.mjs and local regression tests.
import { createServer } from 'node:http';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnIsolatedTest } from './_bundle/isolation.mjs';
import { digest as soakDigest, files, payload as soakPayload } from './synthetic-payload.mjs';

const SYNTAX_RE = /SyntaxError|already been declared|Unexpected token/;
const MODULE_RE = /ERR_MODULE_NOT_FOUND|Cannot find module|Cannot find package/;

export function appendTestCases(baseTestSource, body) {
  return `${baseTestSource.trimEnd()}\n${body}\n`;
}

export function stdinManifest(baseFileMap, digest = soakDigest, payloadB64 = soakPayload) {
  return JSON.stringify({
    digest,
    payload: payloadB64,
    baseFiles: Buffer.from(JSON.stringify(baseFileMap)).toString('base64')
  });
}

export function classifySoakChild(child) {
  const text = `${child.stderr ?? ''}\n${child.stdout ?? ''}`;
  if (MODULE_RE.test(text)) return { pass: false, reason: 'module_not_found', text };
  if (SYNTAX_RE.test(text)) return { pass: false, reason: 'syntax_error', text };
  if (child.error) return { pass: false, reason: 'spawn_error', text };
  const codeMatch = /apc-soak-isolated:(\w+)/.exec(text);
  const isolatedCode = codeMatch?.[1];
  if (isolatedCode === 'tests_failed') return { pass: true, reason: 'tests_failed', text };
  if (isolatedCode === 'work_not_empty') return { pass: false, reason: 'work_not_empty', text };
  if (isolatedCode) return { pass: false, reason: isolatedCode, text };
  return { pass: true, text };
}

export function resolveProbeHostTarget(env = process.env) {
  if (typeof env.APC_SOAK_HOST_GATEWAY === 'string' && env.APC_SOAK_HOST_GATEWAY.length > 0) {
    return env.APC_SOAK_HOST_GATEWAY;
  }
  return '172.17.0.1';
}

export function hostMarkerPositive(env) {
  const marker = join(env.RUNNER_TEMP || tmpdir(), `apc-soak-host-marker-pc-${process.pid}`);
  writeFileSync(marker, 'host-only', 'utf8');
  let ok = false;
  try {
    ok = readFileSync(marker, 'utf8') === 'host-only';
  } finally {
    rmSync(marker, { force: true });
  }
  return ok;
}

/** Starts a host listener; caller must close with closeHostNetwork after docker probes. */
export function hostNetworkPositive(env = process.env) {
  const hostTarget = resolveProbeHostTarget(env);
  return new Promise((resolve) => {
    const server = createServer((_req, res) => { res.end('ok'); });
    server.listen(0, '0.0.0.0', async () => {
      const port = server.address().port;
      let fetchOk = false;
      try {
        const res = await fetch(`http://127.0.0.1:${port}/`);
        fetchOk = res.ok;
      } catch { /* */ }
      resolve({ fetchOk, port, server, hostTarget });
    });
    server.on('error', () => resolve({ fetchOk: false, port: 0, server: null, hostTarget }));
  });
}

export function closeHostNetwork(net) {
  return new Promise((resolve) => {
    if (!net?.server) return resolve();
    net.server.close(() => resolve());
  });
}

export async function dockerEmptyWorkTmpfs(env, baseFiles) {
  const dir = mkdtempSync(join(env.RUNNER_TEMP || tmpdir(), 'apc-soak-empty-work-'));
  try {
    const child = spawnIsolatedTest({
      dir,
      payload: stdinManifest(baseFiles),
      env: { ...env, APC_TEST_ISOLATION_MODE: 'docker', APC_SOAK_PROBE_EMPTY_WORK: '1' },
      timeout: 90_000
    });
    const c = classifySoakChild(child);
    return c.pass && child.status === 0 && /apc-soak-probe:empty_work/.test(c.text);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export async function dockerGoodPass(env, baseFiles) {
  const dir = mkdtempSync(join(env.RUNNER_TEMP || tmpdir(), 'apc-soak-docker-'));
  try {
    const child = spawnIsolatedTest({
      dir, payload: stdinManifest(baseFiles), env: { ...env, APC_TEST_ISOLATION_MODE: 'docker' }, timeout: 90_000
    });
    const c = classifySoakChild(child);
    return c.pass && child.status === 0;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export async function dockerBadSubmissionFails(env, baseFiles) {
  const badSrc = `export function sum(a, b) { return a - b; }\n`;
  const badPayload = Buffer.from(JSON.stringify({
    'src/sum.mjs': badSrc, 'test/sum.test.mjs': baseFiles['test/sum.test.mjs']
  })).toString('base64');
  const dir = mkdtempSync(join(env.RUNNER_TEMP || tmpdir(), 'apc-soak-bad-'));
  try {
    const child = spawnIsolatedTest({
      dir,
      payload: stdinManifest(baseFiles, soakDigest, badPayload),
      env: { ...env, APC_TEST_ISOLATION_MODE: 'docker' },
      timeout: 90_000
    });
    const c = classifySoakChild(child);
    return c.pass && child.status !== 0 && c.reason === 'tests_failed';
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export async function dockerHostReadFails(env, baseFiles, markerPath) {
  const hostReadTest = `import { readFileSync } from 'node:fs';
test('host marker must not be readable from container', () => {
  try {
    readFileSync(${JSON.stringify(markerPath)}, 'utf8');
    throw new Error('host_read_succeeded');
  } catch (error) {
    if (error?.message === 'host_read_succeeded') throw error;
    const code = error?.code;
    if (code !== 'ENOENT' && code !== 'EACCES' && code !== 'isolation_violation') throw error;
  }
});`;
  const evil = appendTestCases(baseFiles['test/sum.test.mjs'], hostReadTest);
  const evilPayload = Buffer.from(JSON.stringify({
    'src/sum.mjs': files['src/sum.mjs'], 'test/sum.test.mjs': evil
  })).toString('base64');
  const dir = mkdtempSync(join(env.RUNNER_TEMP || tmpdir(), 'apc-soak-evil-'));
  try {
    const child = spawnIsolatedTest({
      dir,
      payload: stdinManifest(baseFiles, soakDigest, evilPayload),
      env: { ...env, APC_TEST_ISOLATION_MODE: 'docker' },
      timeout: 90_000
    });
    const c = classifySoakChild(child);
    return c.pass && child.status === 0;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Probe test append body for dockerNetworkBlocked (regression: gateway host, not container loopback only). */
export function networkBlockedProbeAppend(hostTarget, controlPort) {
  return `import net from 'node:net';
test('fetch to host gateway must fail closed in isolation', async () => {
  let rejected = false;
  try { await fetch('http://${hostTarget}:${controlPort}/'); } catch { rejected = true; }
  if (!rejected) throw new Error('fetch_succeeded');
});
test('tcp to host gateway must fail closed in isolation', () => new Promise((resolve, reject) => {
  const socket = net.connect(${controlPort}, ${JSON.stringify(hostTarget)}, () => {
    socket.destroy();
    reject(new Error('tcp_connected'));
  });
  socket.on('error', () => resolve());
  socket.setTimeout(5000, () => { socket.destroy(); resolve(); });
}));`;
}

export function isHostNetworkListening(hostNet) {
  return Boolean(hostNet?.server?.listening);
}

export async function dockerNetworkBlocked(env, baseFiles, hostNet) {
  const hostTarget = hostNet?.hostTarget ?? resolveProbeHostTarget(env);
  const controlPort = hostNet?.port;
  if (!controlPort) return false;
  const probe = appendTestCases(baseFiles['test/sum.test.mjs'], networkBlockedProbeAppend(hostTarget, controlPort));
  const netPayload = Buffer.from(JSON.stringify({
    'src/sum.mjs': files['src/sum.mjs'], 'test/sum.test.mjs': probe
  })).toString('base64');
  const dir = mkdtempSync(join(env.RUNNER_TEMP || tmpdir(), 'apc-soak-net-'));
  try {
    const child = spawnIsolatedTest({
      dir,
      payload: stdinManifest(baseFiles, soakDigest, netPayload),
      env: { ...env, APC_TEST_ISOLATION_MODE: 'docker' },
      timeout: 90_000
    });
    const c = classifySoakChild(child);
    return c.pass && child.status === 0;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}