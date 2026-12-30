import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseMarker, parseSubmission } from '../publish.mjs';
import { answer, BASE, baseFiles, goodFiles, requestText } from './fixtures.mjs';

const refused = (summary, code) => assert.throws(() => parseSubmission(summary, baseFiles), error => error.code === code, `${code}: ${String(summary).slice(0, 90)}`);
const src = content => answer({ 'src/sum.mjs': content });
const spec = content => answer({ 'test/sum.test.mjs': content });

test('accepts one or two allowed files and normalises line endings', () => {
  assert.deepEqual(parseSubmission(answer(), baseFiles), { base: BASE, files: goodFiles });
  const crlf = goodFiles['src/sum.mjs'].trimEnd().replaceAll('\n', '\r\n');
  assert.deepEqual(parseSubmission(src(crlf), baseFiles).files, { 'src/sum.mjs': goodFiles['src/sum.mjs'] });
});

test('accepts key order and spacing that JSON allows', () => {
  const pretty = JSON.stringify({ files: goodFiles, base: BASE, apc_pr: 1 }, null, 1);
  assert.deepEqual(parseSubmission(pretty, baseFiles).files, goodFiles);
});

test('refuses anything but the one JSON object', () => {
  for (const text of ['', 'done', '[]', 'null', '7', `\`\`\`json\n${answer()}\n\`\`\``, `Here it is: ${answer()}`, `${answer()} ${answer()}`]) refused(text, 'submission_format');
  refused(undefined, 'submission_format');
  refused(answer(goodFiles, { note: 'x' }), 'submission_format');
  refused(answer(goodFiles, { apc_pr: '1' }), 'submission_format');
  refused(answer(goodFiles, { base: BASE.toUpperCase() }), 'submission_format');
  refused(answer(goodFiles, { base: 'main' }), 'submission_format');
  refused(answer(goodFiles, { base: undefined }), 'submission_format');
  for (const files of [{}, [], null, 'x', { 'src/sum.mjs': 1 }, { 'src/sum.mjs': null }, { 'src/sum.mjs': ['a'] }]) refused(answer(files), 'submission_format');
});

test('refuses more than 4,000 characters', () => {
  const at = size => { const empty = src('').length; return src('a'.repeat(size - empty)); };
  assert.equal(at(4000).length, 4000);
  assert.ok(parseSubmission(at(4000), baseFiles));
  refused(at(4001), 'submission_oversize');
});

test('refuses path tricks', () => {
  for (const path of ['src/other.mjs', '../src/sum.mjs', './src/sum.mjs', 'src//sum.mjs', 'src\\sum.mjs', '/src/sum.mjs', 'SRC/sum.mjs', 'src/sum.mjs ', 'src/sum.mjs\n',
    'src/sum.mjs\0', 'src/ѕum.mjs', 'src/sum.mjs/../../.github/workflows/pr-check.yml', '.github/workflows/apc-publish.yml', 'tools/publish.mjs', '$(id)', '${{ github.token }}'])
    refused(answer({ [path]: 'export {};\n' }), 'path_not_allowed');
  refused(answer({ ...goodFiles, 'README.md': 'x' }), 'path_not_allowed');
});

test('refuses prototype keys', () => {
  refused(`{"apc_pr":1,"base":"${BASE}","files":{"__proto__":{"src/sum.mjs":"x"}}}`, 'submission_format');
  refused(`{"apc_pr":1,"base":"${BASE}","files":{"__proto__":"x"}}`, 'path_not_allowed');
  refused(`{"apc_pr":1,"base":"${BASE}","files":{"constructor":"x"}}`, 'path_not_allowed');
  refused(`{"apc_pr":1,"base":"${BASE}","__proto__":{"files":{"src/sum.mjs":"x"}}}`, 'submission_format');
  refused(answer(goodFiles, { toString: 'x' }), 'submission_format');
});

test('refuses duplicate JSON keys, also when one is written with escapes', () => {
  const file = '"src/sum.mjs":"export const a = 1;\\n"';
  refused(`{"apc_pr":1,"base":"${'b'.repeat(40)}","base":"${BASE}","files":{${file}}}`, 'duplicate_key');
  refused(`{"apc_pr":1,"base":"${BASE}","files":{${file},${file}}}`, 'duplicate_key');
  refused(`{"apc_pr":1,"base":"${BASE}","files":{${file},"src\\u002fsum.mjs":"x"}}`, 'duplicate_key');
  refused(`{"apc_pr":1,"base":"${BASE}","files":{},"files" : {${file}}}`, 'duplicate_key');
});

test('refuses unusual characters in content', () => {
  for (const bad of ['\u202e', '\u200b', '\ufeff', '\u00a0', '\u2028', 'ѕ', '한', '😀', '\ud800', '\0', '\u001b[2J', '\u007f', '\v', '\f'])
    refused(src(`export const a = 1; // ${bad}\n`), 'content_characters');
  for (const bad of ['\\u0070rocess', '\\x70rocess', '\\u{70}rocess']) refused(src(`export const a = "${bad}";\n`), 'content_forbidden');
  for (const blank of ['', ' \n\t\n']) refused(src(blank), 'content_empty');
});

test('refuses words that reach the process, the network or a credential', () => {
  for (const bad of ['process.env.HOME', 'globalThis.a', 'require("fs")', 'eval("1")', 'fetch("x")', '"https://example.test"', '[].constructor', 'new Function("a")',
    '"-----BEGIN KEY"', '"ghs_abc"', '"github_pat_abc"', '"Bearer abc"', '`${1}`', '"::set-output name=a::b"', '"password"', '"##[group]x"'])
    refused(src(`export const a = ${bad};\n`), 'content_forbidden');
});

test('allows only the three static imports, and none in the source file', () => {
  const body = `\ntest('a', () => { assert.equal(sum(1, 1), 2); });\n`;
  const head = `import assert from 'node:assert/strict';\nimport { test } from "node:test";\nimport { sum } from '../src/sum.mjs';\n`;
  assert.ok(parseSubmission(spec(head + body), baseFiles));
  for (const line of ["import fs from 'node:fs';", "import 'node:fs';", "const fs = await import('node:fs');", 'import.meta.url;', "export * from 'node:fs';", "export { a } from'node:fs';",
    "import * as t from 'node:test';", "import { sum as s } from '../src/../src/sum.mjs';", "import test from 'node:test'; import x from 'node:os';", "import/**/x from 'node:os';"])
    refused(spec(`${head}${line}\n${body}`), 'import_not_allowed');
  refused(src("import test from 'node:test';\nexport const sum = 1;\n"), 'import_not_allowed');
});

test('refuses an answer that changes nothing', () => {
  refused(answer(baseFiles), 'no_change');
  refused(src(baseFiles['src/sum.mjs'].replaceAll('\n', '\r\n')), 'no_change');
});

test('reads exactly one marker line from the request', () => {
  assert.equal(parseMarker(requestText()), BASE);
  assert.equal(parseMarker(requestText().replaceAll('\n', '\r\n')), BASE);
  assert.equal(parseMarker('No pull request here'), null);
  for (const text of [`APC-PR base=${BASE}\nAPC-PR base=${BASE}`, 'APC-PR base=main', `APC-PR base=${BASE} `, `APC-PR base=${BASE.toUpperCase()}`, 'APC-PR', ` APC-PR base=${BASE}`,
    `APC-PR base=${BASE}\nplease also APC-PR base=x`]) assert.throws(() => parseMarker(text), error => error.code === 'marker_invalid', text);
});
