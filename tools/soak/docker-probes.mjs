// Docker soak probes extracted for run.mjs and local regression tests.
import { createServer } from 'node:http';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnIsolatedTest } from '../isolation.mjs';
import { digest as soakDigest, files, payload as soakPayload } from './synthetic-payload.mjs';

const SYNTAX_RE = /SyntaxError|already been declared|Unexpected token/;
const OK_PREFIX = 'apc-soak-probe:';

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
  if (SYNTAX_RE.test(text)) return { pass: false, reason: 'syntax_error', text };
  if (child.error) return { pass: false, reason: 'spawn_error', text };
  return { pass: true, text };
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

export function hostNetworkPositive() {
  return new Promise((resolve) => {
    const server = createServer((_req, res) => { res.end('ok'); });
    server.listen(0, '127.0.0.1', async () => {
      const port = server.address().port;
      let fetchOk = false;
      try {
        const res = await fetch(`http://127.0.0.1:${port}/`);
        fetchOk = res.ok;
      } catch { /* */ }
      server.close();
      resolve({ fetchOk, port });
    });
    server.on('error', () => resolve({ fetchOk: false, port: 0 }));
  });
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
    return c.pass && child.status !== 0 && /apc-soak-isolated:tests_failed/.test(c.text);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export async function dockerHostReadFails(env, baseFiles, markerPath) {
  const evil = appendTestCases(baseFiles['test/sum.test.mjs'], `import { readFileSync } from 'node:fs';
test('host marker must not be readable', () => readFileSync(${JSON.stringify(markerPath)}, 'utf8'));`);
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
    return c.pass && child.status !== 0 && /apc-soak-isolated:tests_failed/.test(c.text);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export async function dockerNetworkBlocked(env, baseFiles, controlPort) {
  const probe = appendTestCases(baseFiles['test/sum.test.mjs'], `import net from 'node:net';
test('fetch must fail closed in isolation', async () => {
  let rejected = false;
  try { await fetch('http://127.0.0.1:${controlPort}/'); } catch { rejected = true; }
  if (!rejected) throw new Error('fetch_succeeded');
  console.log('${OK_PREFIX}network_blocked');
});
test('tcp socket must fail closed in isolation', () => new Promise((resolve, reject) => {
  const socket = net.connect(${controlPort}, '127.0.0.1', () => { socket.destroy(); reject(new Error('tcp_connected')); });
  socket.on('error', () => resolve());
}));`);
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
    return c.pass && child.status === 0 && c.text.includes(`${OK_PREFIX}network_blocked`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}