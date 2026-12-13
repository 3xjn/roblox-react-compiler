import assert from 'node:assert/strict';
import test from 'node:test';
import {compileJavaScriptModule} from '../dist/javascript-module.js';

function lower(code) {
  const result = compileJavaScriptModule(code, {
    filename: 'local.js', strict: true, globals: [], bindings: [],
    operations: {name:'ops', valueType:{module:'runtime', name:'Operations'}},
    nulls: {name:'nulls', valueType:{module:'runtime', name:'Nulls'}},
  });
  assert.deepEqual(result.diagnostics, []);
  return result.source;
}

test('argument packets and immutable local props compile to direct reads', () => {
  const code = lower('export function f(props) { const {x: alias, ...rest} = props; const sum = alias + 1; return () => [sum, rest]; }');
  assert.match(code, /: unknown = __t\w+\[0\];/);
  assert.doesNotMatch(code, /\.binding\("\w+", "(props|alias|sum|rest)"\)/);
  assert.match(code, /\.objectRest\(/);
});

test('temporal dead zones, mutations, hoisted reads and module bindings retain checked storage', () => {
  for (const [body, name] of [
    ['export const outer = 1;', 'outer'],
    ['function f(x) { x++; return x; }', 'x'],
    ['function f() { const c = 1; c = 2; }', 'c'],
    ['function f(a=b, b=1) { return a; }', 'b'],
    ['function f() { return read(); const x = 1; function read() { return x; } }', 'x'],
    ['function f() { const {x = x} = {}; return x; }', 'x'],
    ['function f() { const [x] = [1]; return x; }', 'x'],
    ['function f() { const get = () => x; return get(); const x = 1; }', 'x'],
  ]) assert.match(lower(body), new RegExp('\\.binding\\("\\w+", "' + name + '"\\)'), body);
});
