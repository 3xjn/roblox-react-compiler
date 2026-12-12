import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { compileComponent, compileProject } from '../dist/index.js';

test('finite mapped props retain optional keys and scalar value types', () => {
  const result = compileComponent(`
    type Names = Partial<Record<'header' | 'body', string>>;
    export function View({names}: {names?: Names}) {
      return <div className={names?.header} />;
    }`, { filename: 'View.tsx', exports: ['View'], bindings: [], nativeTags: ['div'] });
  assert.deepEqual(result.diagnostics, []);
  for (const key of ['header', 'body']) {
    assert.match(result.source, new RegExp(`"${key}"\\?: [^;]*string;`));
  }
});

test('callback parameters import types from the JS companion declaration', t => {
  const dir = mkdtempSync(join(tmpdir(), 'callback-contract-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const write = (name, code) => writeFileSync(join(dir, name), code);
  write('package.json', '{"type":"module","name":"example"}');
  write('format.mjs', 'export const suffix = "!";');
  write('format.d.mts', 'export interface Format { text: (key: string) => string } export declare const suffix: string;');
  write('View.tsx', `
    import {type Format, suffix} from './format.mjs';
    export function View() {
      return <div format={(format: Format) => format.text(suffix)} />;
    }`);
  const result = compileProject({ entryFile: join(dir, 'View.tsx'), exports: ['View'],
    platform: 'roblox', component: {nativeTags: ['div']} });
  assert.deepEqual(result.diagnostics, []);
  const view = result.files.find(file => file.filename === 'modules/m0.ts').source;
  assert.match(view, /import type \{ Format as \w+ \} from "\.\.\/declarations\/d\d+"/);
  assert.match(view, /format: __CssNativeType/);
});
