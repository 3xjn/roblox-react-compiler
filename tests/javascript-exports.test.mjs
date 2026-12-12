import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { compileProject } from '../dist/index.js';

test('a JS barrel keeps a value whose declaration only exposes a namespace', t => {
  const dir = mkdtempSync(join(tmpdir(), 'js-barrel-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const write = (file, text) => writeFileSync(join(dir, file), text);
  write('package.json', '{"type":"module","name":"example"}');
  write('part.mjs', 'export const Portal = 42;');
  write('part.d.mts', 'export declare namespace Portal { type Props = {}; }');
  write('index.mjs', 'export { Portal as Layer } from "./part.mjs";');
  write('entry.mjs', 'import { Layer } from "./index.mjs"; export const value = Layer;');
  const result = compileProject({ entryFile: join(dir, 'entry.mjs'), exports: ['value'], platform: 'roblox' });
  assert.deepEqual(result.diagnostics, []);
  assert.ok(result.files);
  assert.equal(result.modules.length, 3);
});

test('snapshot exports allow module initialization but reject deferred mutations', t => {
  const dir = mkdtempSync(join(tmpdir(), 'js-snapshot-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const entryFile = join(dir, 'enum.mjs');
  const compile = code => {
    writeFileSync(entryFile, code);
    return compileProject({ entryFile, exports: ['Mode'], platform: 'roblox' });
  };
  const result = compile('export var Mode; (function (m) { m.Open = "open"; })(Mode || (Mode = {}));');
  assert.deepEqual(result.diagnostics, []);
  assert.ok(result.files);
  const deferred = compile('export let Mode = 0; export function change() { Mode = 1; }');
  assert.ok(deferred.diagnostics.some(d => d.code === 'graph-live-binding'));
  assert.equal(deferred.files, undefined);
});
