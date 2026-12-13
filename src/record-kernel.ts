import ts from 'typescript';

// Symbolically follow writes to a fresh, unobserved record. Only expressions
// reachable from the returned fields are emitted. Each branch has its own
// scalar environment, so a later assignment cannot change an earlier field.
export function recordKernel(
  fn: ts.FunctionDeclaration, checker: ts.TypeChecker, slots: string[],
  op: (name:string,...args:string[])=>string,
  shape: (size:number)=>string,
  field: (expression:string, dependencies:string[])=>string,
): string | undefined {
  if (!fn.body || !ts.isSourceFile(fn.parent) || !slots.length || slots.length > 8 ||
      fn.parameters.some(p=>!ts.isIdentifier(p.name)||p.initializer||p.dotDotDotToken)) return;
  const [first,...rest]=fn.body.statements;
  const end=rest.pop();
  if (!first || !ts.isVariableStatement(first) || first.declarationList.declarations.length!==1 ||
      !(first.declarationList.flags & ts.NodeFlags.Const) || !end || !ts.isReturnStatement(end) ||
      !end.expression || !ts.isIdentifier(end.expression)) return;
  const decl=first.declarationList.declarations[0]!;
  if (!ts.isIdentifier(decl.name)||!decl.initializer||!ts.isObjectLiteralExpression(decl.initializer)) return;
  const sym=(n:ts.Node)=>checker.getSymbolAtLocation(n);
  const output=sym(decl.name);
  if (!output || sym(end.expression)!==output || !rest.some(ts.isIfStatement)) return;
  type Env=Map<ts.Symbol,string>;
  const env:Env=new Map(), mutable=new Set<ts.Symbol>();
  for (const [index,p] of fn.parameters.entries()) {
    const s=sym(p.name);
    if (!s || env.has(s)) return;
    // Keep symbolic inputs distinct from quoted source strings, even when
    // the latter happen to contain a generated identifier.
    env.set(s,'\x01'+index+'\x02');
  }
  // Bound expansion before allocating any shapes in the enclosing module.
  let budget=512;
  const unsupported={};
  function bail():never {throw unsupported;}
  function bounded(value:string):string {
    if (--budget<0 || value.length>4096) bail();
    return value;
  }
  function test(expr:ts.Expression, scope:Env):string {
    if (ts.isParenthesizedExpression(expr)) return test(expr.expression,scope);
    if (ts.isBinaryExpression(expr)) {
      const token=expr.operatorToken.kind;
      if (token===ts.SyntaxKind.AmpersandAmpersandToken || token===ts.SyntaxKind.BarBarToken)
        return bounded('('+test(expr.left,scope)+' '+ts.tokenToString(token)+' '+test(expr.right,scope)+')');
    }
    return op('truthy',value(expr,scope));
  }
  function value(expr:ts.Expression, scope:Env):string {
    if (ts.isParenthesizedExpression(expr)) return value(expr.expression,scope);
    if (ts.isIdentifier(expr)) {
      const s=sym(expr);
      if (s && scope.has(s)) return scope.get(s)!;
      if (expr.text==='undefined' && !s?.declarations?.length) return 'undefined';
      return bail();
    }
    if (ts.isStringLiteral(expr)) return JSON.stringify(expr.text);
    if (ts.isNumericLiteral(expr) && Number.isFinite(Number(expr.text))) return String(Number(expr.text));
    if (expr.kind===ts.SyntaxKind.TrueKeyword || expr.kind===ts.SyntaxKind.FalseKeyword)
      return String(expr.kind===ts.SyntaxKind.TrueKeyword);
    if (ts.isConditionalExpression(expr))
      return bounded('('+test(expr.condition,scope)+' ? '+value(expr.whenTrue,scope)+' : '+value(expr.whenFalse,scope)+')');
    if (ts.isBinaryExpression(expr)) {
      const left=value(expr.left,scope), right=value(expr.right,scope);
      switch(expr.operatorToken.kind) {
        case ts.SyntaxKind.QuestionQuestionToken:
          if (!ts.isIdentifier(expr.left)) return bail();
          return bounded('('+left+' === undefined ? '+right+' : '+left+')');
        case ts.SyntaxKind.MinusToken: return bounded(op('binary','"-"',left,right));
        case ts.SyntaxKind.EqualsEqualsEqualsToken: return bounded(op('strictEqual',left,right));
        case ts.SyntaxKind.ExclamationEqualsEqualsToken: return bounded('(!'+op('strictEqual',left,right)+')');
      }
    }
    if (ts.isTemplateExpression(expr)) {
      const parts=[JSON.stringify(expr.head.text)];
      for (const span of expr.templateSpans)
        parts.push(op('string',value(span.expression,scope)),JSON.stringify(span.literal.text));
      return bounded('('+parts.join(' + ')+')');
    }
    return bail();
  }
  function key(expr:ts.Expression,scope:Env):string {
    if (ts.isStringLiteral(expr) && expr.text!=='__proto__') return JSON.stringify(expr.text);
    if (ts.isConditionalExpression(expr))
      return bounded('('+test(expr.condition,scope)+' ? '+key(expr.whenTrue,scope)+' : '+key(expr.whenFalse,scope)+')');
    return bail();
  }
  const sizes:number[]=[];
  const outputs:string[][]=[];
  function emit(statements:readonly ts.Statement[], scope:Env, fields:string[]):string {
    if (--budget<0 || fields.length>64) bail();
    for (const [index,st] of statements.entries()) {
      if (ts.isVariableStatement(st) && (st.declarationList.flags & ts.NodeFlags.BlockScoped)) {
        for (const d of st.declarationList.declarations) {
          if (!ts.isIdentifier(d.name) || !d.initializer) return bail();
          const s=sym(d.name);
          if (!s || scope.has(s)) return bail();
          scope.set(s,value(d.initializer,scope));
          if (st.declarationList.flags & ts.NodeFlags.Let) mutable.add(s);
        }
      } else if (ts.isIfStatement(st)) {
        const tail=statements.slice(index+1);
        const branch=(body?:ts.Statement)=>emit(
          body ? [...(ts.isBlock(body)?body.statements:[body]),...tail] : tail,
          new Map(scope),fields.slice());
        return bounded('if ('+test(st.expression,scope)+') { '+branch(st.thenStatement)+' } else { '+branch(st.elseStatement)+' }');
      } else if (ts.isExpressionStatement(st) && ts.isBinaryExpression(st.expression) &&
                 st.expression.operatorToken.kind===ts.SyntaxKind.EqualsToken) {
        const {left,right}=st.expression;
        const rhs=value(right,scope);
        if (ts.isIdentifier(left)) {
          const s=sym(left);
          if (!s || !mutable.has(s) || !scope.has(s)) return bail();
          scope.set(s,rhs);
        } else if (ts.isElementAccessExpression(left) && ts.isIdentifier(left.expression) && sym(left.expression)===output) {
          fields.push(key(left.argumentExpression,scope),rhs);
        } else return bail();
      } else return bail();
    }
    if (!fields.length || fields.length>64 || sizes.length>=8) return bail();
    sizes.push(fields.length/2);
    bounded(fields.join(', '));
    outputs.push(fields);
    return 'return \0;';
  }
  try {
    const fields:string[]=[];
    for (const item of decl.initializer.properties) {
      if (!ts.isPropertyAssignment(item)) return;
      const n=item.name;
      if (ts.isComputedPropertyName(n)) fields.push(key(n.expression,env));
      else if ((ts.isIdentifier(n)||ts.isStringLiteral(n)) && n.text!=='__proto__') fields.push(JSON.stringify(n.text));
      else return;
      fields.push(value(item.initializer,env));
    }
    const body=emit(rest,env,fields);
    let index=0;
    const resolve=(text:string)=>text.replace(/\x01(\d+)\x02/g,(_,i)=>slots[Number(i)]!);
    function project(text:string):string {
      const deps=slots.filter((_,i)=>text.includes('\x01'+i+'\x02'));
      const expression=resolve(text);
      if (!deps.length || deps.length>4 || deps.includes(expression)) return expression;
      return field(expression,deps);
    }
    return 'if ('+op('scalarInputs',...slots)+') { '+resolve(body).replace(/\0/g,()=>{
      const fields=outputs[index]!;
      return shape(sizes[index++]!)+'(['+fields.map(project).join(', ')+'])';
    })+' }';
  } catch(error) {
    if (error!==unsupported) throw error;
    return;
  }
}
