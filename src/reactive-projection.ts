import ts from 'typescript';

// Closed scalar mappers may select a module constant or build one data
// property. The runtime guards the namespace, String ABI and returned data.
export function mappingPlan(node:ts.SignatureDeclaration,checker:ts.TypeChecker) {
  if(!ts.isArrowFunction(node)&&!ts.isMethodDeclaration(node)&&!ts.isFunctionExpression(node))return;
  const param=node.parameters[0];
  if(!node.body||node.parameters.length!==1||!param||!ts.isIdentifier(param.name)||
    param.initializer||param.dotDotDotToken||node.asteriskToken||
    node.modifiers?.some(m=>m.kind===ts.SyntaxKind.AsyncKeyword))return;
  const symbol=checker.getSymbolAtLocation(param.name);
  if(!symbol)return;
  const input=(n:ts.Node)=>ts.isIdentifier(n)&&checker.getSymbolAtLocation(n)===symbol;
  let namespace:string|undefined,key:string|undefined,convert=false,record=false;
  function result(n:ts.Expression|undefined):boolean {
    if(!n)return false;
    if(ts.isParenthesizedExpression(n))return result(n.expression);
    if(n.kind===ts.SyntaxKind.NullKeyword)return true;
    if(ts.isIdentifier(n)){
      const d=checker.getSymbolAtLocation(n)?.valueDeclaration;
      if(!d||!ts.isVariableDeclaration(d)||!ts.isVariableDeclarationList(d.parent)||
        !(d.parent.flags&ts.NodeFlags.Const)||!ts.isVariableStatement(d.parent.parent)||
        !ts.isSourceFile(d.parent.parent.parent)||!d.initializer||!ts.isObjectLiteralExpression(d.initializer))return false;
      record=true;
      return true;
    }
    if(!ts.isObjectLiteralExpression(n)||n.properties.length!==1)return false;
    const item=n.properties[0]!;
    if(!ts.isPropertyAssignment(item))return false;
    if(ts.isComputedPropertyName(item.name)){
      const read=item.name.expression;
      if(!ts.isPropertyAccessExpression(read)||!ts.isIdentifier(read.expression)||ts.isOptionalChain(read)||
        !checker.getSymbolAtLocation(read.expression)?.declarations?.some(ts.isNamespaceImport))return false;
      if(namespace&&(namespace!==read.expression.text||key!==read.name.text))return false;
      namespace=read.expression.text;key=read.name.text;
    }else if(!ts.isIdentifier(item.name)||item.name.text==='__proto__')return false;
    const v=item.initializer;
    if(ts.isCallExpression(v)&&!ts.isOptionalChain(v)&&ts.isIdentifier(v.expression)&&v.expression.text==='String'&&
      !checker.getSymbolAtLocation(v.expression)&&v.arguments.length===1&&input(v.arguments[0]!))convert=true;
    else if(!ts.isStringLiteral(v)&&!input(v))return false;
    record=true;
    return true;
  }
  function returns(s:ts.Statement):boolean {
    if(ts.isBlock(s))return s.statements.length===1&&returns(s.statements[0]!);
    return ts.isReturnStatement(s)&&result(s.expression);
  }
  if(ts.isBlock(node.body)){
    const statements=node.body.statements;
    if(!statements.length||!returns(statements.at(-1)!))return;
    for(const stmt of statements.slice(0,-1)){
      if(!ts.isIfStatement(stmt)||stmt.elseStatement||!returns(stmt.thenStatement))return;
      const test=stmt.expression;
      if(!input(test)&&!(ts.isBinaryExpression(test)&&input(test.left)&&
        test.operatorToken.kind===ts.SyntaxKind.EqualsEqualsEqualsToken&&ts.isStringLiteral(test.right)))return;
    }
  }else if(!result(node.body))return;
  return record?{namespace,key,convert}:undefined;
}

// Candidate discovery only. The runtime must also prove that the executed
// path read plain data, called pure operations and wrote only a fresh record.
export function recordProjection(node:ts.FunctionDeclaration,checker:ts.TypeChecker):boolean {
  if(!node.body || !ts.isSourceFile(node.parent) || node.parameters.length!==2 ||
    node.parameters.some(p=>!ts.isIdentifier(p.name)||p.initializer||p.dotDotDotToken))return false;
  const [start,...rest]=node.body.statements;
  const end=rest.at(-1);
  if(!start||!ts.isVariableStatement(start)||start.declarationList.declarations.length!==1||
    !end||!ts.isReturnStatement(end)||!end.expression||!ts.isIdentifier(end.expression)||
    !rest.some(ts.isForInStatement))return false;
  const out=start.declarationList.declarations[0]!;
  if(!ts.isIdentifier(out.name)||!out.initializer||!ts.isObjectLiteralExpression(out.initializer)||
    out.initializer.properties.length||checker.getSymbolAtLocation(end.expression)!==checker.getSymbolAtLocation(out.name))return false;
  let valid=true;
  function visit(n:ts.Node):void {
    if(!valid)return;
    if(ts.isIdentifier(n)){
      if(ts.isPropertyAccessExpression(n.parent)&&n.parent.name===n)return;
      const decl=checker.getSymbolAtLocation(n)?.valueDeclaration;
      if(decl&&decl.pos>=node.pos&&decl.end<=node.end&&decl!==node)return;
      // A read of a realm global through the tracing provider always bails.
      if(!decl&&n.text==='Object'&&ts.isPropertyAccessExpression(n.parent)&&n.parent.expression===n)return;
      valid=false;return;
    }
    if(ts.isFunctionLike(n)||ts.isClassLike(n)||ts.isArrayBindingPattern(n)||ts.isObjectBindingPattern(n)||ts.isSpreadElement(n)||
      ts.isObjectLiteralExpression(n)&&n!==out.initializer||ts.isArrayLiteralExpression(n)||
      n.kind===ts.SyntaxKind.ThisKeyword||ts.isMetaProperty(n)||ts.isJsxElement(n)||
      ts.isJsxSelfClosingElement(n)||ts.isJsxFragment(n)||ts.isRegularExpressionLiteral(n)||
      ts.isVariableDeclarationList(n)&&!(n.flags&ts.NodeFlags.Const)) {valid=false;return;}
    ts.forEachChild(n,visit);
  }
  visit(node.body);
  return valid;
}

// Called only for a traced builder with a fused first read (const v=a[k]).
// Each remaining statement must depend only on this entry and the second
// parameter. Runtime guards still verify reads, effects and output writes.
export function independentEntries(loop:ts.ForInStatement,checker:ts.TypeChecker):boolean {
  const body=loop.parent;
  if(!ts.isBlock(body)||!ts.isFunctionDeclaration(body.parent)||body.statements.length!==3||
    body.statements[1]!==loop||!ts.isBlock(loop.statement))return false;
  const source=checker.getSymbolAtLocation(loop.expression);
  if(!source||source!==checker.getSymbolAtLocation(body.parent.parameters[0]!.name))return false;
  const first=body.statements[0]!;
  if(!ts.isVariableStatement(first))return false;
  const out=checker.getSymbolAtLocation(first.declarationList.declarations[0]!.name);
  if(!out)return false;
  function unsafe(n:ts.Node):boolean {
    if(ts.isIdentifier(n)&&checker.getSymbolAtLocation(n)===source)return true;
    if(ts.isStatement(n)&&!ts.isBlock(n)&&!ts.isVariableStatement(n)&&!ts.isExpressionStatement(n)&&
      !ts.isIfStatement(n)&&!ts.isContinueStatement(n)&&!ts.isEmptyStatement(n))return true;
    if(ts.isBinaryExpression(n)&&n.operatorToken.kind>=ts.SyntaxKind.FirstAssignment&&
      n.operatorToken.kind<=ts.SyntaxKind.LastAssignment){
      if(n.operatorToken.kind!==ts.SyntaxKind.EqualsToken||!ts.isElementAccessExpression(n.left)||
        !ts.isIdentifier(n.left.expression)||checker.getSymbolAtLocation(n.left.expression)!==out)return true;
    }
    if(ts.isDeleteExpression(n)||ts.isPostfixUnaryExpression(n)||ts.isPrefixUnaryExpression(n)&&
      (n.operator===ts.SyntaxKind.PlusPlusToken||n.operator===ts.SyntaxKind.MinusMinusToken))return true;
    return ts.forEachChild(n,unsafe)===true;
  }
  return !loop.statement.statements.slice(1).some(unsafe);
}

// A constant null return, or a leading null guard, can be certified without
// trusting the remainder of a user-supplied callback.
export function nullReturn(node:ts.SignatureDeclaration,checker:ts.TypeChecker):'always'|'null'|undefined {
  if(!ts.isArrowFunction(node)&&!ts.isFunctionExpression(node)&&!ts.isFunctionDeclaration(node)&&!ts.isMethodDeclaration(node))return;
  if(!node.body||node.parameters.some(p=>!ts.isIdentifier(p.name)||p.initializer||p.dotDotDotToken))return;
  if(!ts.isBlock(node.body))return node.body.kind===ts.SyntaxKind.NullKeyword?'always':undefined;
  const first=node.body.statements[0];
  if(!first)return;
  if(ts.isReturnStatement(first)&&first.expression?.kind===ts.SyntaxKind.NullKeyword)return 'always';
  const param=node.parameters[0];
  if(!param||!ts.isIfStatement(first)||!ts.isBinaryExpression(first.expression))return;
  const test=first.expression;
  const symbol=checker.getSymbolAtLocation(param.name);
  if(!symbol||symbol.declarations?.length!==1||!ts.isIdentifier(test.left)||checker.getSymbolAtLocation(test.left)!==symbol||
    test.operatorToken.kind!==ts.SyntaxKind.EqualsEqualsEqualsToken||test.right.kind!==ts.SyntaxKind.NullKeyword)return;
  const ret=ts.isBlock(first.thenStatement)?first.thenStatement.statements[0]:first.thenStatement;
  if(ret&&ts.isReturnStatement(ret)&&ret.expression?.kind===ts.SyntaxKind.NullKeyword)return 'null';
}

export interface Projection {
  // n = numeric value, s = primitive string, t = typeof only.
  readonly inputs: string;
  readonly kernel?: (parameters: readonly string[]) => string;
}

/** Only closed, scalar computations can be reused across calls. Reject an
 * entire function on the first unproved read, write or effect. No component
 * names, module paths or observed values participate in this decision. */
export function projection(node: ts.FunctionDeclaration, checker: ts.TypeChecker): Projection | undefined {
  if (!node.body || !ts.isSourceFile(node.parent) || !node.parameters.length || node.parameters.length > 4) return;
  const parameters = new Map<ts.Symbol, number>();
  for (const [i,p] of node.parameters.entries()) {
    if (!ts.isIdentifier(p.name) || p.initializer || p.dotDotDotToken) return;
    const symbol = checker.getSymbolAtLocation(p.name);
    if (!symbol || parameters.has(symbol)) return;
    parameters.set(symbol, i);
  }
  const inputs: string[] = [];
  const locals = new Map<ts.Symbol,string>();
  const declarations: string[] = [];
  let arithmetic = 0;
  let readsString = false;
  function input(expr: ts.Expression, kind: string): string | undefined {
    if (!ts.isIdentifier(expr)) return;
    const symbol = checker.getSymbolAtLocation(expr);
    if (!symbol) return;
    const index = parameters.get(symbol);
    if (index === undefined || (inputs[index] && inputs[index] !== kind)) return;
    inputs[index] = kind;
    return '@' + index;
  }
  // For numeric projections emit a second body using native arithmetic. For
  // predicates the checked body runs on cache misses, preserving UTF-16 reads.
  function visit(expr: ts.Expression): string | undefined {
    if (ts.isParenthesizedExpression(expr)) return visit(expr.expression);
    if (ts.isNumericLiteral(expr) && Number.isFinite(Number(expr.text))) return String(Number(expr.text));
    if (ts.isIdentifier(expr)) {
      const symbol = checker.getSymbolAtLocation(expr);
      if (symbol && locals.has(symbol)) return locals.get(symbol);
      return input(expr, 'n');
    }
    if (ts.isBinaryExpression(expr)) {
      const operator = ts.tokenToString(expr.operatorToken.kind);
      if (!operator || !['+', '-', '*', '/', '===', '!==', '<', '>', '<=', '>=', '&&', '||'].includes(operator)) return;
      const left = visit(expr.left), right = visit(expr.right);
      if (!left || !right) return;
      if (['+', '-', '*', '/'].includes(operator)) arithmetic++;
      else predicate = true;
      return '(' + left + ' ' + operator + ' ' + right + ')';
    }
    if (ts.isStringLiteral(expr)) { predicate = true; return 'literal'; }
    if (ts.isTypeOfExpression(expr)) { predicate = true; return input(expr.expression, 't'); }
    if (ts.isCallExpression(expr) && !expr.questionDotToken && ts.isPropertyAccessExpression(expr.expression)
      && !expr.expression.questionDotToken && expr.expression.name.text === 'charCodeAt'
      && expr.arguments.length === 1 && ts.isNumericLiteral(expr.arguments[0]!)
      && input(expr.expression.expression, 's')) {
      readsString = true;
      return 'code';
    }
    return;
  }
  let predicate = false;
  const statements = node.body.statements;
  for (const statement of statements.slice(0,-1)) {
    if (!ts.isVariableStatement(statement) || !(statement.declarationList.flags & ts.NodeFlags.Const)) return;
    for (const decl of statement.declarationList.declarations) {
      if (!ts.isIdentifier(decl.name) || !decl.initializer) return;
      const expression = visit(decl.initializer);
      if (!expression) return;
      const symbol = checker.getSymbolAtLocation(decl.name);
      if (!symbol || locals.has(symbol) || parameters.has(symbol)) return;
      const name = '_numeric' + locals.size;
      declarations.push('const ' + name + ' = ' + expression + ';');
      locals.set(symbol,name);
    }
  }
  const last = statements.at(-1);
  if (!last || !ts.isReturnStatement(last) || !last.expression) return;
  const body = visit(last.expression);
  if (!body || node.parameters.some((_, i) => !inputs[i])) return;
  const signature = inputs.join('');
  if (locals.size <= 24 && !predicate && !readsString && arithmetic > 0) {
    // The tuple mapper and guarded positional call use the same arithmetic.
    // Keep local values as locals so repeated uses never expand the tree.
    const block = '{ ' + declarations.join(' ') + ' return ' + body + '; }';
    return {inputs: signature, kernel: args => block.replace(/@(\d+)/g, (_, i) => args[Number(i)]!)};
  }
  if (readsString && /^st?$/.test(signature)) return {inputs: signature};
  return;
}
