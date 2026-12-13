import test from 'node:test';
import assert from 'node:assert/strict';
import { compileJavaScriptModule } from '../dist/javascript-module.js';

function lower(source) {
  const result = compileJavaScriptModule(source, {
    filename: 'projection.js', strict: true, globals: [], bindings: [],
    operations: {name:'ops', valueType:{module:'runtime', name:'Operations'}},
    nulls: {name:'nulls', valueType:{module:'runtime', name:'Nulls'}},
  });
  assert.deepEqual(result.diagnostics, []);
  return result.source;
}

test('closed record builders trace reads and reject captured or escaping work', () => {
  const build=body=>lower('let outside=1; function f(a,b){const out={};for(const k in a){'+body+'}return out}');
  assert.match(build('if(a[k])out[k]=b[k](a[k]);'),/\.recordBuilder\(/);
  for(const body of ['out[k]=outside','out[k]=this[k]','out[k]=()=>a[k]','out[k]={x:a[k]}','out[k]=arguments[0]']){
    assert.doesNotMatch(build(body),/\.recordBuilder\(/,body);
  }
  assert.match(lower('const f=()=>null;'),/\.nullReturn\(/);
  assert.match(lower('function f(x){if(x===null)return null;return x()}'),/\.nullReturn\(/);
  for(const source of ['const f=(x=g())=>null','function f(x){x();return null}','function f(x){if(x==null)return null;return x()}']){
    assert.doesNotMatch(lower('function g(){};'+source),/\.nullReturn\(/);
  }
});

test('fixed slots preserve argument observation and spread fallback', () => {
  const output=lower('function fixed(a,b){return b} function rest(...a){return a} function outer(){return ()=>arguments.length} fixed(1,undefined);fixed(...rest(1))');
  assert.match(output, /"fixed", 2, "ordinary"\)/);
  assert.match(output, /\.functionSlots\(/);
  assert.match(output, /"rest", 0, "ordinary"\)/);
  assert.match(output, /"outer", 0, "ordinary"\)/);
  assert.match(output, /\.callSlots\(/);
  assert.match(output, /\.restArguments\(\w+, 0\)/);
  assert.match(output, /\.callSpread\(/);
  const mixed=lower('function f(obj,x,...xs){return obj.fn?.(x,...xs)}');
  assert.match(mixed,/\.restArguments\(\w+, 2\)/);
  assert.match(mixed,/\.arraySpread\(/);
  assert.match(mixed,/\.call\(/);
});

test('closed numeric projections keep coercion fallback and compile a positional kernel', () => {
  const output = lower('export function ratio(x,lo,hi) {return (x-lo)*100/(hi-lo)}');
  assert.match(output, /"ordinary", "nnn", __t\w+, true/);
  assert.match(output, /"ratio": \(input: .*Binding<readonly \[number, number, number\]>\) => input.map\(__t\w+\)/);
  assert.match(output, /values\[2\] as number/);
  assert.match(output, /\.binary\("\/"/);
});

test('a predicate may depend on the type but not identity of a second input', () => {
  const output = lower('function predicate(k,v) {const a=k.charCodeAt(0);return a===65 && typeof v==="function"}');
  assert.match(output, /"ordinary", "st", undefined/);
});

test('mutable and unsupported reads cannot become projections', () => {
  assert.doesNotMatch(lower('export function f(x){return x*2+1} f=()=>0;'), /export const nativeBindings/);
  assert.doesNotMatch(lower('function f(x){return x*2+1}'), /export const nativeBindings/);
  for (const body of [
    'let n=1;function f(x){return x*n+1}',
    'function f(x){return x.value*2+1}',
    'function f(x){return x()*2+1}',
    'function f(x=1){return x*2+1}',
    'function f(x){x++;return x*2+1}',
    'function f(k,v){const x=k.charCodeAt(0);return x && v}',
    'function f(k,v){const x=k.charCodeAt(0);return x && typeof v && v}',
    'function f(k){return k.other(0)}',
    'function f(x){return x + "2" + 1}',
  ]) assert.doesNotMatch(lower(body), /"ordinary", "[nst]+"/, body);
});
