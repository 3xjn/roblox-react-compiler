import assert from 'node:assert/strict';
import test from 'node:test';
import ts from 'typescript';
import {compileJavaScriptModule} from '../dist/javascript-module.js';

function lower(code,bindings=[]) {
  const result = compileJavaScriptModule(code, {
    filename: 'local.js', strict: true, globals: [], bindings,
    operations: {name:'ops', valueType:{module:'runtime', name:'Operations'}},
    nulls: {name:'nulls', valueType:{module:'runtime', name:'Nulls'}},
  });
  assert.deepEqual(result.diagnostics, []);
  return result.source;
}

test('pairwise array tests preserve callback bindings and lazy reads',()=>{
  const test=body=>lower('function f(a,b){return a.refs.some('+body+')}');
  assert.match(test('(x,i)=>x!==b[i]'),/\.callIndexedTest\([\s\S]*false\)/);
  assert.match(test('(x,i)=>x===b[i]'),/\.callIndexedTest\([\s\S]*true\)/);
  for(const body of ['(x,i)=>x==b[i]','(x,i)=>x!==b[x]','(x,i)=>i!==b[i]',
      '(x,i)=>x!==b.list[i]','(x,i)=>x!==x[i]','(x,i)=>x!==b?.[i]','(x=0,i)=>x!==b[i]']){
    assert.doesNotMatch(test(body),/\.callIndexedTest\(/,body);
  }
  assert.doesNotMatch(lower('function f(a){const y=a.some((x,i)=>x!==b[i]);const b=[];return y}'),/\.callIndexedTest\(/);
});

test('only transparent context readers and bounded destructures get subscriptions',()=>{
  const reader='export function useData(){const data=R.useContext(C);if(data===undefined){throw 1}return data}';
  const prefix='const R={},C={};';
  const code=lower(prefix+reader);
  assert.match(code,/\.linkContext\(/);
  assert.match(code,/\.contextValue\(/);
  for(const rejected of [prefix.replace('const','let')+reader,prefix+reader.replace('throw 1','return C'),
    prefix+reader.replace('return data','return data.value'),prefix+reader.replace('===','!=='),
    prefix+reader.replace('useData()','useData(arg)'),prefix+reader.replace('C);','C);R.log();')])
    assert.doesNotMatch(lower(rejected),/\.(linkContext|contextValue)\(/);
  const bindings=[{module:'dep',name:'read',valueType:{module:'runtime',name:'Reader'}}];
  const consume=(pattern,call='read()')=>lower('import {read} from "dep"; export function test(){const '+pattern+'='+call+'; return a}',bindings);
  assert.match(consume('{z:a,b,c:b2}'),/\.contextSelection\(.*\["b","c","z"\]\)/);
  assert.doesNotMatch(consume('{a,...rest}'),/contextSelection/);
  assert.doesNotMatch(consume('{["x"]:a}'),/contextSelection/);
  assert.doesNotMatch(consume('{a}','read(1)'),/contextSelection/);
});

test('context records flow only through fixed free call arguments without escaping',()=>{
  const bindings=[{module:'dep',name:'read',valueType:{module:'runtime',name:'Reader'}}];
  const consumer=body=>lower('import {read} from "dep"; export function f(send){const {data}=read();'+body+'}',bindings);
  assert.match(consumer('return send(1,{data})'),/\.flowStart\(\w+, "data", 2,/);
  for(const source of ['return data','return send({...data})','return send({data,...{}})',
    'return send({data,data:0})','return ()=>send({data})','return send({data},data)',
    'return send({data,cb:()=>data})','return send.fn({data})']){
    assert.doesNotMatch(consumer(source),/\.flowStart\(/);
  }
  const wrapper=body=>lower('function helper(send,p){'+body+'}');
  for(const source of ['const {data}=p;return send(data)','const x=p.data??0;return send(x)',
    'const {data:d=1}=p;return send(d)']){
    assert.match(wrapper(source),/\.forwarding\(/);
    assert.match(wrapper(source),/\.flowCall\(/);
  }
  for(const source of ['const {data}=p;return send(data.x)','const {data}=p;return ()=>send(data)',
    'const {data,...rest}=p;return send(data)','const {data}=p;return send(...data)',
    'const {data}=p;return send(data,p.data)','return send(p,new.target)',
    'const {data}=p;return send(data,arguments)','const {data}=p;return send({data})']){
    assert.doesNotMatch(wrapper(source),/\.forwarding\(/);
  }
});

test('template substitutions use ordered string conversion including traced keys', () => {
  const code=lower('function f(x,y){return `(${x})${y()}%`}');
  assert.match(code,/"\(" \+ \w+\.string\(__t\w+\) \+ "\)" \+ \w+\.string\(\w+\.callSlots\(.*\)\) \+ "%"/);
  assert.doesNotMatch(code,/\.binary\("\+"/);
  assert.match(lower('function f(x){return `${x}`}'),/return \(\w+\.string\(__t\w+\)\)/);
  const traced=lower('function f(a,b){const out={};for(const k in a){out[`data-${k}`]=a[k]}return out}');
  assert.match(traced,/\.recordBuilder\(/);
  assert.match(traced,/"data-" \+ \w+\.string\(/);
  assert.match(lower('function f(x){return ""+x}'),/\.binary\("\+"/);
});

test('template choices preformat scalar outcomes and retain ordered live conditions', () => {
  const code=lower('export function run(f){return `${(f()?-1:1)*50}% ${f()?"left":"right"} ${f()?-0:3}`}');
  assert.match(code,/const __formats = \[\["-50% left 0","-50% left 3"/);
  assert.doesNotMatch(code,/\.(string|unary|binary)\(/);
  const {outputText}=ts.transpileModule(code,{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS}});
  const exports={};
  new Function('exports',outputText)(exports);
  const ops={object:()=>({}),define:(o,k,v)=>o[k]=v,truthy:Boolean,
    functionSlots:body=>(...args)=>body(undefined,undefined,...args),
    callSlots:(fn,receiver,count,...args)=>fn.apply(receiver,args)};
  const {run}=exports.create({__javascriptValues:{ops,nulls:{}}});
  for(let mask=0;mask<8;mask++){
    const inputs=[mask&4,mask&2,mask&1];
    const expected=`${inputs[0]?'-50':'50'}% ${inputs[1]?'left':'right'} ${inputs[2]?0:3}`;
    let calls=0;
    assert.equal(run(()=>inputs[calls++]),expected);
    assert.equal(calls,3);
  }
  let calls=0;
  assert.throws(()=>run(()=>{if(++calls===2)throw Error('stop');return true}),/stop/);
  assert.equal(calls,2);
  assert.match(lower('function f(x){return `x:${x?1:2}px`}'),/\? "x:1px" : "x:2px"/);
  for(const source of ['`${x?1:2}${y}`','`'+'${x?1:2}'.repeat(5)+'`'])
    assert.doesNotMatch(lower('function f(x,y){return '+source+'}'),/const __formats/);
  for(const expr of ['b?x:1','(b?-1:1)*x','(b?x():1)*2','(b?"left":1)*2'])
    assert.match(lower('function f(b,x){return `${'+expr+'}`}'),/\.string\(/);
});

test('entry loops read values lazily and only hoist stable projected guards', () => {
  const filter='function choose(k,v){return k.charCodeAt(0)===97 && typeof v==="number"}';
  const body='function f(x,emit){for(const k in x){const v=x[k];if(choose(k,v)){emit(()=>[k,v])}}}';
  const fast=lower(filter+body);
  assert.match(fast,/\.readEntries\(__t\w+, __t\w+\)/);
  assert.doesNotMatch(fast,/\.callSlots\(.*\.read\(/);
  for(const code of [filter+';choose=()=>false;'+body,filter+body.replace('choose(k,v)','choose(v,k)'),
    filter+body.replace('if(choose(k,v))','if(choose(k,v)) return; else')]){
    assert.match(lower(code),/\.readEntries\(__t\w+\)/);
  }
  for(const loop of ['const v=y[k]','const v=x[k];x=y','const v=x[y]','const v=x[k];v=0','const v=x[k],w=v']){
    assert.doesNotMatch(lower('function f(x,y){for(const k in x){'+loop+'}}'),/\.readEntries\(/);
  }
});

test('dense dependency vectors keep callee identity and sparse arrays stay observable', () => {
  const code=lower('function f(r,h,x){r.useMemo(h,[x,undefined]); h(x,[]); r.other(h,[false])}');
  assert.equal(code.match(/\.callWithArray\(/g)?.length,3);
  assert.match(code,/undefined\], 2\)/);
  assert.match(code,/\[\], 0\)/);
  for(const args of ['x,[,x]','x,[...x]','x,x','x,[x],x','...x,[x]']){
    assert.doesNotMatch(lower('function f(h,x){h('+args+')}'),/\.callWithArray\(/);
  }
});

test('inline arrows defer source identity until the hook target is known', () => {
  const code=lower('function f(r,x){return r.other((v,w=1)=>x+v+w,[x,undefined])}');
  assert.match(code,/\.callWithClosure\(/);
  assert.match(code,/undefined\], 2, 1\)/);
  assert.match(lower('function f(h){h(()=>null,[])}'),/\[\], 0, 0, "always"\)/);
  assert.match(lower('function f(h){h(x=>{if(x===null)return null;return x},[1])}'),/\[1\], 1, 1, "null"\)/);
  for(const args of ['function(){},[]','(...xs)=>xs,[]','()=>1,[,]','()=>1,[...x]','()=>1,x','()=>1,[],1']){
    assert.doesNotMatch(lower('function f(h,x){h('+args+')}'),/\.callWithClosure\(/);
  }
});

test('static record reads share plans without grouping observable initializers', () => {
  const code=lower('function f(x,y){const {a,b:c,...d}=x;const {a:e,b:g,...h}=y;return [a,c,d,e,g,h]}');
  assert.equal(code.match(/\.readPattern\(/g)?.length,1);
  assert.equal(code.match(/__readPatterns\[0\]\(/g)?.length,2);
  const defaults=lower('function f(x){const {a=1,b:alias=false,c=null,d="yes",e=true,...rest}=x;return [a,alias,c,d,e,rest]}');
  assert.match(defaults,/\.readPattern\(\["a","b","c","d","e"\], true\)/);
  assert.equal(defaults.match(/=== undefined \?/g)?.length,5);
  assert.doesNotMatch(defaults,/\.objectRest\(/);
  for(const pattern of ['a,b=a,c','a,b=x(),c','a,[x]:b,c','a,b:{y},c','a,b,c=()=>a']){
    assert.doesNotMatch(lower('function f(x){const {'+pattern+'}=x}'),/\.readPattern\(/);
  }
});

test('exclusive switch arms avoid exception handlers and test cases before default', () => {
  const code=lower('function f(x,a,b){switch(x){case a(): { x(); break; } default: return 5; case b(): break;}}');
  assert.equal(code.match(/\.strictEqual\(/g)?.length,2);
  assert.match(code,/else if .*strictEqual/);
  assert.doesNotMatch(code,/SwitchBreak|catch \(/);
  for(const body of ['case 1: x(); case 2: break;', 'case 1: if(x) break; x(); break;', 'default: { if(x) break; x(); }']){
    assert.match(lower('function f(x){switch(x){'+body+'}}'),/catch \(/);
  }
});

test('fixed local tuples use native returns only with unobservable initialization order', () => {
  const code=lower('function f(hook){ const [value,setValue]=hook(); return ()=>setValue(value) }');
  assert.match(code,/const \[\w+, \w+\] = \w+\.callPair\(\w+, undefined, 0\)/);
  const method=lower('function f(x,g){const [a,b]=x.hook(g()); return b(a)}');
  assert.match(method,/\.get\((\w+), "hook"\)[\s\S]*\.callPair\(\w+, \1, 1, /);
  assert.match(lower('function f(x){const [a,b]=x;return b(a)}'),/\.unpackFixed\(\w+, 2\)/);
  for(const call of ['x?.hook()', 'x.hook(...x)', 'x[g()]()']){
    assert.doesNotMatch(lower('function f(x,g){const [a,b]='+call+';return b(a)}'),/\.callPair\(/);
  }
  assert.doesNotMatch(code,/\.iterator\(|\.binding\("const"/);
  for (const body of [
    'const [x,y=x]=a;', 'const [x,...y]=a;', 'const [x,,y]=a;',
    'const [x,y]=a; y=3;', 'const [x,y]=a(()=>x);',
    'const read=()=>x; const [x,y]=a(read);',
    'const [x,y]=a; function read(){return x}',
    'const [x,{y}]=a;', 'let [x,y]=a;'
  ]) {
    const checked=lower('function f(a){'+body+'}');
    assert.doesNotMatch(checked,/\.(unpackFixed|callPair)\(/,body);
    assert.match(checked,/\.iterator\(/,body);
  }
});

test('counted loops preserve separate cells when closures can escape', () => {
  assert.doesNotMatch(lower('function f(a){for(let i=0;i<4;i++){if(i)continue;a(i)}}'),/finally/);
  assert.match(lower('function f(a){for(let i=0;i<4;i++){a(()=>i)}}'),/finally/);
  assert.match(lower('function f(a){for(let i=a(()=>i);i<4;i++){a(i)}}'),/finally/);
});

test('iteration locals can use native per-iteration storage when never rebound', () => {
  for(const op of ['of','in']){
    const code=lower('function f(a){for(const key '+op+' a){a(()=>key)}}');
    assert.doesNotMatch(code,/\.binding\("const", "key"\)/);
    assert.match(lower('function f(a){for(let key '+op+' a){key=1}}'),/\.binding\("let", "key"\)/);
    assert.match(lower('function f(a){for(const key '+op+' key){a(key)}}'),/\.binding\("const", "key"\)/);
  }
});

test('argument packets and immutable local props compile to direct reads', () => {
  const code = lower('export function f(props) { const {x: alias, ...rest} = props; const sum = alias + 1; return () => [sum, rest]; }');
  assert.match(code, /\.functionSlots\(\(__t\w+: unknown, __t\w+: unknown, __t\w+: unknown\)/);
  assert.doesNotMatch(code, /\.binding\("\w+", "(props|alias|sum|rest)"\)/);
  assert.match(code, /\.objectRest\(/);
});

test('computed literals bind shape dependencies in source order and retain spread fallback', () => {
  const fast=lower('function f(key,value,style){return {position:"relative",[key()]:value(),...style}}');
  assert.match(fast,/\.computedShape\(2\)/);
  assert.match(fast,/__computedShapes\[0\]\(\["position", "relative", \w+\.key\(\w+\.callSlots\(.*\), \w+\.callSlots\(/);
  assert.match(fast,/\.spreadObject\(/);
  for(const body of ['a:1,[key]:()=>1','a:1,get [key](){return 1}','__proto__:null,[key]:1','...x,[key]:1']){
    assert.doesNotMatch(lower('function f(key,x){return {'+body+'}}'),/\.computedShape\(/);
  }
});

test('static object literals share key metadata and keep evaluated values separate', () => {
  const output=lower('function f(x){const a={x, ok:false};return {x:a,ok:x()}}');
  assert.equal(output.match(/\.literalShape\(/g)?.length,1);
  assert.equal(output.match(/__literalShapes\[0\]\(/g)?.length,2);
  for(const literal of ['{...x}', '{[x]:1}', '{a:1,a:2}', '{__proto__:x}', '{get x(){return 1}}']){
    assert.doesNotMatch(lower('function f(x){return '+literal+'}'),/\.literalShape\(/);
  }
});

test('method-bearing records reuse only the key order, including before spreads', () => {
  const staticKeys=lower('function f(x){return {a:x(),read(v){return this.a+v+x()}, "go-now"(){return x}}}');
  assert.match(staticKeys,/\.literalShape\(\["a","read","go-now"\]\)/);
  assert.match(staticKeys,/"read", 1, "method"/);
  assert.match(staticKeys,/"go-now", 0, "method"/);
  assert.doesNotMatch(staticKeys,/\.namedValue\(|\.define\(/);
  const mixed=lower('function f(key,x){return {[key()]:x(),read(){return this},...x}}');
  assert.match(mixed,/\.computedShape\(2\)/);
  assert.match(mixed,/"read", 0, "method"/);
  assert.match(mixed,/\.spreadObject\(/);
  const prefix=lower('function f(x){return {a:x,m(){return this.a},...x,b:2}}');
  assert.match(prefix,/\.literalShape\(\["a","m"\]\)/);
  assert.ok(prefix.indexOf('.spreadObject(')<prefix.indexOf('.define('));
  for(const literal of ['{[x()](){return 1}}','{get x(){return 1}}','{a:1,a(){}}','{__proto__:x,m(){}}']){
    assert.doesNotMatch(lower('function f(x){return '+literal+'}'),/\.(computedShape|literalShape)\(/);
  }
});

test('field calls only move inert operands across method lookup', () => {
  const fast=lower('function f(r,x){r.run();return r.read(x,null,false,1,"ok")}');
  assert.match(fast,/\.callField\(\w+, "run", 0\)/);
  assert.match(fast,/\.callField\(\w+, "read", 5,/);
  for(const body of ['r.read(x())','r.read(x.y)','r.read(...x)','r?.read(x)','r.read?.(x)',
    'r[x](1)','let a=x;a=2;r.read(a)']){
    assert.doesNotMatch(lower('function f(r,x){'+body+'}'),/\.callField\(\w+, "read"/);
  }
});

test('branch lowering preserves short-circuiting and operand values', () => {
  const code=lower('function f(a,b){if(a.x===b && !a.y)return a||b;return b(a).x}');
  assert.match(code,/if \(\(.*\.strictEqual\(.*\.get\(.*"x"\).* && \(!.*\.truthy\(/);
  assert.match(code,/\.get\(.*\.callSlots\(/);
  assert.match(code,/\.truthy\(\w+\) \? \w+ : \w+/);
  assert.match(lower('function g(a){return a?.f(a)}'), /=== undefined/);
});

test('live field transfers retain receiver identity and fall back on dynamic references', () => {
  const code=lower('function create(x){const r={next:x,commit:()=>{r.value=r.next}};return r}');
  assert.match(code,/\.forwardField\(.*\.binding\("const", "r"\).*"value", "next"\)/);
  assert.match(lower('function f(x){return x.a=x.b}'),/return \w+\.forwardField\(/);
  for(const right of ['x?.b','y.b','x[y]','x.b()','x.b+1']){
    assert.doesNotMatch(lower('function f(x,y){return x.a='+right+'}'),/\.forwardField\(/);
  }
  assert.doesNotMatch(lower('function f(x){return x().a=x().b}'),/\.forwardField\(/);
});

test('logical slots keep the exact operand and evaluate effectful alternatives once', () => {
  for(const operator of ['&&','||','??']){
    const code=lower(`export function run(x,f){return x ${operator} f()}`);
    assert.doesNotMatch(code,/\(\(\) => \{ const \w+: unknown = \w+;/);
    const {outputText}=ts.transpileModule(code,{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS}});
    const exports={};
    new Function('exports',outputText)(exports);
    const ops={object:()=>({}),define:(o,k,v)=>o[k]=v,truthy:Boolean,
      functionSlots:body=>(...args)=>body(undefined,undefined,...args),
      callSlots:(fn,receiver,count,...args)=>fn.apply(receiver,args)};
    const {run}=exports.create({__javascriptValues:{ops,nulls:{value:null}}});
    for(const x of [undefined,null,false,0,-0,NaN,'',true,1,'x',{}]){
      let calls=0;
      const shouldCall=operator==='&&'?!!x:operator==='||'?!x:x==null;
      assert.equal(run(x,()=>{calls++;return 42}),shouldCall?42:x);
      assert.equal(calls,Number(shouldCall));
    }
    assert.match(lower(`function f(x,y){return x.value ${operator} y}`),/const \w+: unknown = \w+\.get\(/);
  }
});

test('captured method arguments perform lookup before a temporal dead zone error', () => {
  const code=lower('export function run(host){function call(){return host.read(token)} const token=call();return token}');
  assert.match(code,/!== \w+ \? \w+\.callField\(/);
  const {outputText}=ts.transpileModule(code,{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS}});
  const exports={};
  new Function('exports',outputText)(exports);
  const events=[];
  const ops={object:()=>({}),define:(o,k,v)=>o[k]=v,get:(o,k)=>o[k],
    functionSlots:body=>(...args)=>body(undefined,undefined,...args),
    callSlots:(fn,receiver,count,...args)=>fn.apply(receiver,args),
    binding:(_,name)=>name,read:name=>{events.push(name);throw new ReferenceError(name)}};
  const {run}=exports.create({__javascriptValues:{ops,nulls:{}}});
  assert.throws(()=>run({get read(){events.push('getter');return ()=>1}}),ReferenceError);
  assert.deepEqual(events,['getter','token']);
});

test('mutating a property preserves the fixed receiver and computed key bindings', () => {
  const code=lower('function update(key, value){const ref={};ref[key]=value;return ref[key]}');
  assert.doesNotMatch(code, /\.binding\("\w+", "(ref|key|value)"\)/);
  assert.match(code, /\.set\(/);
  assert.match(lower('function f(i,a){a[i++]=42}'), /\.binding\("let", "i"\)/);
});

test('stable module functions use native recursion and lexical reads guard early access', () => {
  const code=lower('export function a(){return b()} function b(){return token} const token=a();');
  assert.doesNotMatch(code,/\.binding\("let", "(a|b)"\)/);
  assert.match(code,/=== __t\w+ \? \w+\.read\(\w+\.binding\("const", "token"\)\) : __t\w+/);
  assert.match(lower('function f(){} function replace(x){f=x}'),/\.binding\("let", "f"\)/);
  assert.match(lower('const x=1; function update(obj){({x}=obj)}'),/\.write\(/);
});

test('immutable captures preserve reentrant and partial initialization without per-call cells', () => {
  const code=lower('export function f(source){function read(){return x} function later(){return y} const {x,y}=source(read,later);return read}');
  assert.doesNotMatch(code,/= \w+\.binding\(|\.initialize\(|\.readPattern\(/);
  const {outputText}=ts.transpileModule(code,{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS}});
  const exports={};
  new Function('exports',outputText)(exports);
  let allocations=0;
  const ops={
    object:()=>({}), define:(o,k,v)=>o[k]=v, requireObject:assert.ok, get:(o,k)=>o[k],
    functionSlots:body=>(...args)=>body(undefined,undefined,...args),
    callSlots:(fn,receiver,count,...args)=>fn.apply(receiver,args),
    binding:(_,name)=>{allocations++;return name},
    read:name=>{throw new ReferenceError(name)},
  };
  const {f}=exports.create({__javascriptValues:{ops,nulls:{}}});
  const first=f(()=>({x:1,y:2}));
  const second=f(()=>({x:undefined,y:3}));
  assert.equal(first(),1);
  assert.equal(second(),undefined);
  assert.equal(allocations,0);
  let saved;
  const third=f((read,later)=>{
    assert.throws(read,/ReferenceError: x/);
    saved=later;
    return {x:false,get y(){
      assert.equal(read(),false);
      assert.throws(later,/ReferenceError: y/);
      return 4;
    }};
  });
  assert.equal(third(),false);
  assert.equal(saved(),4);
  assert.equal(first(),1);
  assert.equal(allocations,2);
  for(const write of ['x=2','({x}=source)','x++','[x]=source','for(x of source){}']){
    const assigned=lower('function f(source){const {x}=source;function edit(){'+write+'}return edit}');
    assert.match(assigned,/= \w+\.binding\("const", "x"\)/,write);
  }
  assert.match(lower('function f(){function g(){} g=()=>1; return g}'),/= \w+\.binding\("let", "g"\)/);
});

test('defaults keep only unsafe parameters checked', () => {
  const code=lower('function render(element,props,options={},style=options.style){let label=props.name;return ()=>[element,options,style,label]}');
  assert.doesNotMatch(code,/\.binding\(/);
  for(const params of ['x=x','x=y,y=1','x=()=>y,y=1','x=(y=2),y=1']){
    assert.match(lower('function f('+params+'){return x}'),/\.binding\("let", "[xy]"\)/);
  }
});

test('standalone let replacements stay native only within a dominated local scope', () => {
  const code=lower('function f(a,b){let x=a; if(b){x=b;} x=x+1; return x}');
  assert.doesNotMatch(code,/\.(binding|write|initialize)\(/);
  assert.match(code,/let (__t\w+): unknown = [^;]+;[\s\S]*\1 = [^;]+;[\s\S]*return \1;/);
  for(const body of [
    'x=1; let x=0;',
    'let x=0; const read=()=>x; x=1; return read();',
    'let x=0; return ()=>{x=1;};',
    'let x=0; x=1; x++;',
    'let x=0; return x=1;',
    'let x=0; x=1; ({x}=a);',
    'let x=0; x=a; for(const k in x){const v=x[k]; x=v;}',
  ]){
    const result=lower('function f(a){'+body+'}');
    if(body.includes('for('))assert.doesNotMatch(result,/\.readEntries\(/);
    else assert.match(result,/\.binding\("let", "x"\)/,body);
  }
});

test('temporal dead zones, mutations and hoisted reads retain checked storage', () => {
  for (const [body, name] of [
    ['function f(){ let x=1; x++; return x }','x'],
    ['function f(x) { x++; return x; }', 'x'],
    ['function f() { const c = 1; c = 2; }', 'c'],
    ['function f(a=b, b=1) { return a; }', 'b'],
    ['function f() { return read(); const x = 1; function read() { return x; } }', 'x'],
    ['function f() { const {x = x} = {}; return x; }', 'x'],
    ['function f() { const [x = 0] = [1]; return x; }', 'x'],
    ['function f() { const get = () => x; return get(); const x = 1; }', 'x'],
  ]) assert.match(lower(body), new RegExp('\\.binding\\("\\w+", "' + name + '"\\)'), body);
});
