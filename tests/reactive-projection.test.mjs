import test from 'node:test';
import assert from 'node:assert/strict';
import ts from 'typescript';
import { compileJavaScriptModule } from '../dist/javascript-module.js';

function lower(source,globals=[],bindings=[]) {
  const result = compileJavaScriptModule(source, {
    filename: 'projection.js', strict: true, globals, bindings,
    operations: {name:'ops', valueType:{module:'runtime', name:'Operations'}},
    nulls: {name:'nulls', valueType:{module:'runtime', name:'Nulls'}},
  });
  assert.deepEqual(result.diagnostics, []);
  return result.source;
}

test('data mapping proofs require closed branches and stable return bindings', () => {
  const source=(body,bind='const')=>lower(bind+' values={x:""}; const callbacks={f(x){'+body+'}};');
  assert.match(source('if(x)return values;return null;'),/\.dataMapping\(/);
  assert.match(source('return {value:x};'),/\.dataMapping\(/);
  const valueType={module:'runtime',name:'Value'};
  const computed=prefix=>lower('import * as keys from "keys";'+prefix+'const f=x=>({[keys.code]:String(x)});',
    [{name:'String',valueType}],[{module:'keys',name:'*',valueType}]);
  assert.match(computed(''),/\.dataMapping\(.*[\s\S]*"keys", "code", true\)/);
  assert.doesNotMatch(computed('function String(x){return x;}'),/\.dataMapping\(/);
  assert.doesNotMatch(source('return values;','let'),/\.dataMapping\(/);
  for(const body of ['x();return values;', 'if(x.y)return values;return null;', 'return {value:x.y};',
    'return {value:x()};','return {[x]:x};','if(x)return values;return x();']){
    assert.doesNotMatch(source(body),/\.dataMapping\(/,body);
  }
});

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

test('record builder iteration projects each value at its own iteration step', () => {
  const build=body=>lower('function make(a,b){const out={};for(const k in a){'+body+'}return out}');
  const fused=build('const v=a[k];if(v)out[k]=v;');
  assert.match(fused,/\.recordBuilder\(/);
  assert.match(fused,/\.readEntries\(/);
  assert.doesNotMatch(fused,/\.keys\(/);
  for (const body of ['const v=b[k];out[k]=v;', 'b[k]();const v=a[k];out[k]=v;']) {
    const code=build(body);
    assert.match(code,/\.recordBuilder\(/);
    assert.doesNotMatch(code,/\.readEntries\(/);
  }
});

test('only isolated fused entries can replay individual writes',()=>{
  const build=body=>lower('function f(a,b){const out={};for(const k in a){const v=a[k];'+body+'}return out}');
  const flag=/\.readEntries\([^)]*, undefined, true\)/;
  assert.match(build('if(b[k]){out[k]=b[k](v);continue;}if(v)out[k]=v;'),flag);
  for(const body of ['out[k]=a.x','if(v)break;','if(v)return out;','b=v;out[k]=b;',
    'b++;out[k]=v;','out[k]+=v;','for(const j in b)out[j]=v;','const other=a;out[k]=other[k]']){
    assert.doesNotMatch(build(body),flag,body);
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

test('record kernels slice conditional writes and retain the coercion path', () => {
  const source='export function make(axis,both,x,y){const out={visible:x!==undefined};'+
    'let label=`${x??0}%`;const delta=`${(y??0)-(x??0)}%`;'+
    'if(axis){out["first"]=label;label="other"}'+
    'out[axis?"height":"width"]=both?delta:label;return out}';
  const code=lower(source);
  assert.match(code,/\.scalarInputs\(/);
  assert.match(code,/\.scalarField\(/);
  const exports={};
  const {outputText}=ts.transpileModule(code,{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS}});
  new Function('exports',outputText)(exports);
  let differences=0;
  const evaluations=[];
  const ops={
    scalarField:compute=>{
      let previous,result;
      return (...args)=>{
        if(!previous || args.some((v,i)=>!Object.is(v,previous[i]))){
          evaluations.push(args);
          result=compute(...args);
          previous=args;
        }
        return result;
      };
    },
    scalarInputs:(...args)=>args.every(x=>['boolean','number','undefined'].includes(typeof x)),
    computedShape:n=>items=>Object.fromEntries(Array.from({length:n},(_,i)=>[items[i*2],items[i*2+1]])),
    functionSlots:fn=>(...args)=>fn(undefined,undefined,...args),
    literalShape:()=>obj=>obj,object:()=>({}),define:(o,k,v)=>o[k]=v,set:(o,k,v)=>o[k]=v,
    truthy:Boolean,strictEqual:(a,b)=>a===b,key:String,string:String,
    binary:(op,a,b)=>{assert.equal(op,'-');differences++;return a-b},
  };
  const {make}=exports.create({__javascriptValues:{ops,nulls:{value:null}}});
  const expected=new Function(source.slice(7)+';return make')();
  make(false,true,1,5);
  evaluations.length=0;
  assert.deepEqual(make(false,true,1,6),expected(false,true,1,6));
  assert.deepEqual(evaluations,[[true,1,6]]);
  evaluations.length=0;
  make(false,true,1,6);
  assert.deepEqual(evaluations,[]);
  for(const axis of [false,true]) for(const both of [false,true]) for(const x of [0,undefined,2.5,NaN,-0]){
    differences=0;
    const result=make(axis,both,x,5);
    assert.deepEqual(result,expected(axis,both,x,5));
    assert.equal(differences,both?1:0);
    result.visible='mutated';
    assert.deepEqual(make(axis,both,x,5),expected(axis,both,x,5));
  }
  let effects=0;
  make(false,false,1,{valueOf(){effects++;return 2}});
  assert.equal(effects,1);
  for(const expr of ['x()','x.value','out','this','outside','x++']){
    const unsafe='const outside=1;function f(x){const out={};if(x){out["v"]='+expr+'}return out}';
    assert.doesNotMatch(lower(unsafe),/\.scalarInputs\(/);
  }
  assert.doesNotMatch(lower(source.replace('"first"','"__proto__"')),/\.scalarInputs\(/);
});

test('closed numeric projections keep coercion fallback and compile a positional kernel', () => {
  const output = lower('export function ratio(x,lo,hi) {return (x-lo)*100/(hi-lo)}');
  assert.match(output, /\.functionSlots\(/);
  assert.equal(output.match(/typeIs\(/g).length,3);
  assert.match(output, /"ratio": \(input: .*Binding<readonly \[number, number, number\]>\) => input.map\(__t\w+\)/);
  assert.match(output, /values\[2\] as number/);
  assert.match(output, /\.binary\("\/"/);
});

test('numeric bindings and positional calls preserve local intermediates and coercion order', () => {
  const source = 'export function delta(a,b){const d=a-b, twice=d+d;return twice/d} export function diff(a,b){return a-b}';
  const output = lower(source);
  const exports = {};
  const {outputText} = ts.transpileModule(output,{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS}});
  new Function('exports','typeIs',outputText)(exports,(v,type)=>typeof v===type);
  let checked=0;
  const ops={
    functionSlots:fn=>(...args)=>fn(undefined,undefined,...args),
    object:()=>({}),define:(o,k,v)=>o[k]=v,
    binary:(op,a,b)=>{checked++;return op==='-'?a-b:op==='+'?a+b:a/b},
  };
  const api=exports.create({__javascriptValues:{ops,nulls:{value:null}}});
  for(const a of [0,-0,2,NaN,Infinity,-Infinity]) for(const b of [0,-0,1,Infinity]){
    const d=a-b;
    for(const [name,expected] of [['diff',d],['delta',(d+d)/d]]){
      assert.ok(Object.is(api[name](a,b),expected));
      assert.ok(Object.is(exports.nativeBindings[name]({map:fn=>fn([a,b])}),expected));
    }
  }
  assert.equal(checked,0);
  const reads=[];
  const arg=n=>({valueOf(){reads.push(n);return n}});
  assert.equal(api.delta(arg(3),arg(1)),2);
  assert.deepEqual(reads,[3,1]);
  assert.ok(Number.isNaN(api.diff(1)));
  assert.equal(api.diff('5',false),5);
  assert.equal(checked,5);
  for(const body of ['const d=a.x;return d-b','let d=a-b;return d','const d=a-b;return d+"x"']){
    assert.doesNotMatch(lower('export function bad(a,b){'+body+'}'),/nativeBindings|typeIs\(/);
  }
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
