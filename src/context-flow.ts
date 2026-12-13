import ts from 'typescript';

// A proof follows the actual JS object through fixed, free calls. Every
// reference must be accounted for, including shorthand fields and captures.
function references(name:ts.Identifier, body:ts.Node, checker:ts.TypeChecker) {
  const symbol=checker.getSymbolAtLocation(name);
  if(!symbol||symbol.declarations?.length!==1)return;
  const found:ts.Identifier[]=[];
  function visit(node:ts.Node) {
    if(node!==name&&ts.isIdentifier(node)&&node.text===name.text){
      const local=ts.isShorthandPropertyAssignment(node.parent)
        ? checker.getShorthandAssignmentValueSymbol(node.parent):checker.getSymbolAtLocation(node);
      if(local===symbol)found.push(node);
    }
    ts.forEachChild(node,visit);
  }
  visit(body);
  return found;
}

function freeArgument(value:ts.Expression,body:ts.Block) {
  const call=value.parent;
  if(!ts.isCallExpression(call)||!ts.isIdentifier(call.expression)||ts.isOptionalChain(call)||
    call.arguments.some(ts.isSpreadElement)||!call.arguments.includes(value))return;
  // Avoid chains and alternate call emitters. Do not cross a function
  // boundary: a captured value can be observed after this render.
  const site=call.parent;
  if(!ts.isReturnStatement(site)&&!ts.isVariableDeclaration(site)&&!ts.isConditionalExpression(site))return;
  for(let n:ts.Node=call;n!==body;n=n.parent){
    if(ts.isFunctionLike(n)||ts.isClassLike(n)||!n.parent)return;
  }
  return call;
}

export function selectionUse(decl:ts.VariableDeclaration,checker:ts.TypeChecker) {
  if(!ts.isObjectBindingPattern(decl.name)||decl.name.elements.length!==1||
    !ts.isVariableDeclarationList(decl.parent)||!(decl.parent.flags&ts.NodeFlags.Const)||
    !ts.isVariableStatement(decl.parent.parent))return;
  const body=decl.parent.parent.parent,field=decl.name.elements[0]!;
  if(!ts.isBlock(body)||!ts.isFunctionLike(body.parent)||!ts.isIdentifier(field.name)||
    field.initializer||field.dotDotDotToken)return;
  const uses=references(field.name,body,checker);
  if(uses?.length!==1)return;
  const property=uses[0]!.parent;
  if(!ts.isShorthandPropertyAssignment(property)||property.objectAssignmentInitializer||
    !ts.isObjectLiteralExpression(property.parent))return;
  const object=property.parent,seen=new Set<string>();
  for(const item of object.properties){
    if((!ts.isShorthandPropertyAssignment(item)&&!ts.isPropertyAssignment(item))||
      !ts.isIdentifier(item.name)||item.name.text==='__proto__'||seen.has(item.name.text))return;
    seen.add(item.name.text);
  }
  const call=freeArgument(object,body);
  if(!call)return;
  const stmt=call.parent;
  if(!ts.isReturnStatement(stmt)&&!ts.isVariableDeclaration(stmt))return;
  return {call,key:property.name.text,index:call.arguments.indexOf(object)+1};
}

export function forwarding(fn:ts.FunctionDeclaration,checker:ts.TypeChecker) {
  if(!fn.body||!ts.isSourceFile(fn.parent)||!fn.parameters.length||
    fn.parameters.some(p=>!ts.isIdentifier(p.name)||p.dotDotDotToken))return;
  const body=fn.body,calls=new Set<ts.CallExpression>();
  let unsafe=false;
  function scan(n:ts.Node){
    if(ts.isMetaProperty(n)||ts.isIdentifier(n)&&n.text==='arguments')unsafe=true;
    ts.forEachChild(n,scan);
  }
  scan(fn);
  if(unsafe)return;
  const slots=fn.parameters.map(()=>[] as string[]);
  for(const [i,param] of fn.parameters.entries()){
    if(fn.parameters.slice(i+1).some(p=>p.initializer))continue;
    const uses=references(param.name as ts.Identifier,body,checker);
    if(!uses?.length)continue;
    const passed:ts.CallExpression[]=[],locals=new Map<string,ts.Identifier[]>();
    const ignored=new Set<string>();
    let valid=true;
    function bind(key:string,id:ts.Identifier){
      const aliases=locals.get(key)??[];
      aliases.push(id);
      locals.set(key,aliases);
    }
    for(const use of uses){
      const call=freeArgument(use,body);
      if(call){passed.push(call);continue;}
      const access=use.parent;
      if(ts.isPropertyAccessExpression(access)&&access.expression===use&&ts.isIdentifier(access.name)){
        const key=access.name.text,parent=access.parent;
        if(ts.isBinaryExpression(parent)&&parent.left===access&&
          (parent.operatorToken.kind===ts.SyntaxKind.EqualsEqualsEqualsToken||
           parent.operatorToken.kind===ts.SyntaxKind.ExclamationEqualsEqualsToken)){
          ignored.add(key);continue;
        }
        const alias=ts.isBinaryExpression(parent)&&parent.left===access&&
          parent.operatorToken.kind===ts.SyntaxKind.QuestionQuestionToken?parent.parent:parent;
        if(ts.isVariableDeclaration(alias)&&ts.isIdentifier(alias.name)&&ts.isVariableDeclarationList(alias.parent)&&
          (alias.parent.flags&ts.NodeFlags.Const)){bind(key,alias.name);continue;}
      }
      if(ts.isVariableDeclaration(access)&&access.initializer===use&&ts.isObjectBindingPattern(access.name)&&
         ts.isVariableDeclarationList(access.parent)&&(access.parent.flags&ts.NodeFlags.Const)){
        for(const item of access.name.elements){
          if(item.dotDotDotToken||!ts.isIdentifier(item.name)||item.propertyName&&!ts.isIdentifier(item.propertyName)){
            valid=false;break;
          }
          bind(item.propertyName?.text??item.name.text,item.name);
        }
        continue;
      }
      valid=false;break;
    }
    if(!valid)continue;
    if(passed.length===uses.length)slots[i]!.push('');
    for(const [key,names] of locals){
      if(ignored.has(key))continue;
      const edges:ts.CallExpression[]=[];
      let ok=true;
      for(const name of names){
        const refs=references(name,body,checker);
        if(!refs?.length){ok=false;break;}
        for(const ref of refs){
          const call=freeArgument(ref,body);
          if(!call){ok=false;break;}
          edges.push(call);
        }
      }
      if(!ok)continue;
      slots[i]!.push(key);
      for(const edge of edges)calls.add(edge);
    }
    if(slots[i]!.length)for(const edge of passed)calls.add(edge);
  }
  return calls.size?{calls,slots}:undefined;
}
