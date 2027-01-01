// Preload (node --import): block fetch and reads outside APC_ISOLATION_ROOT (contract §2.3 measured guard).
import fs from 'node:fs';
import { isAbsolute, relative, resolve } from 'node:path';

const root = process.env.APC_ISOLATION_ROOT ? resolve(process.env.APC_ISOLATION_ROOT) : '';

function underRoot(target) {
  if (!root) return true;
  const abs = resolve(String(target));
  const rel = relative(root, abs);
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel);
}

function guard(path) {
  if (!underRoot(path)) {
    const err = new Error('isolation_violation');
    err.code = 'isolation_violation';
    throw err;
  }
}

if (root) {
  const origReadFileSync = fs.readFileSync.bind(fs);
  fs.readFileSync = (path, ...args) => { guard(path); return origReadFileSync(path, ...args); };
  const origOpenSync = fs.openSync.bind(fs);
  fs.openSync = (path, ...args) => { guard(path); return origOpenSync(path, ...args); };
  const origCreateReadStream = fs.createReadStream.bind(fs);
  fs.createReadStream = (path, ...args) => { guard(path); return origCreateReadStream(path, ...args); };
  const origReadFile = fs.readFile.bind(fs);
  fs.readFile = (path, ...args) => { guard(path); return origReadFile(path, ...args); };
  globalThis.fetch = () => Promise.reject(Object.assign(new Error('isolation_violation'), { code: 'isolation_violation' }));
}