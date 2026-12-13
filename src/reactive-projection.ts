import ts from 'typescript';

export interface Projection {
  // n = numeric value, s = primitive string, t = typeof only.
  readonly inputs: string;
  readonly kernel?: string;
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
  const locals = new Set<ts.Symbol>();
  let arithmetic = 0;
  let readsString = false;
  function input(expr: ts.Expression, kind: string): string | undefined {
    if (!ts.isIdentifier(expr)) return;
    const symbol = checker.getSymbolAtLocation(expr);
    if (!symbol) return;
    const index = parameters.get(symbol);
    if (index === undefined || (inputs[index] && inputs[index] !== kind)) return;
    inputs[index] = kind;
    return '(values[' + index + '] as number)';
  }
  // For numeric projections emit a second body using native arithmetic. For
  // predicates the checked body runs on cache misses, preserving UTF-16 reads.
  function visit(expr: ts.Expression): string | undefined {
    if (ts.isParenthesizedExpression(expr)) return visit(expr.expression);
    if (ts.isNumericLiteral(expr) && Number.isFinite(Number(expr.text))) return String(Number(expr.text));
    if (ts.isIdentifier(expr)) {
      const symbol = checker.getSymbolAtLocation(expr);
      if (symbol && locals.has(symbol)) return 'local';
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
      if (!ts.isIdentifier(decl.name) || !decl.initializer || !visit(decl.initializer)) return;
      const symbol = checker.getSymbolAtLocation(decl.name);
      if (!symbol) return;
      locals.add(symbol);
    }
  }
  const last = statements.at(-1);
  if (!last || !ts.isReturnStatement(last) || !last.expression) return;
  const body = visit(last.expression);
  if (!body || node.parameters.some((_, i) => !inputs[i])) return;
  const signature = inputs.join('');
  if (!locals.size && !predicate && !readsString && arithmetic >= 2) {
    return {inputs: signature, kernel: '(values: readonly unknown[]): number => ' + body};
  }
  if (readsString && /^st?$/.test(signature)) return {inputs: signature};
  return;
}
