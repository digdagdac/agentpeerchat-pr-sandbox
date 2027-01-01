// Fixed synthetic submission bytes for GHA soak (not from room).
import { createHash } from 'node:crypto';
import { baseFiles, goodFiles, REPO_ID } from '../test/fixtures.mjs';

export const SOAK_MARKER = 'apc164-synthetic-soak-v1';
export const repositoryId = String(REPO_ID);
export const files = goodFiles;
export const payload = Buffer.from(JSON.stringify(files)).toString('base64');
export const digest = createHash('sha256').update(SOAK_MARKER).digest('hex');
export { baseFiles };