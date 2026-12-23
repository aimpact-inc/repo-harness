/** The syntax tree that the `CodeBoundaries` and `StateBoundaries` rules read. `source-parser.ts` builds it. */
import type { ImportReferenceKind } from '../../core/ci/code-boundaries';

export interface AstBase {
  readonly kind: string;
  readonly start: number;
  readonly end: number;
  readonly line: number;
  readonly column: number;
  parent?: AstNode;
  /** Children that a rule must visit and this shape does not name: class heritage, decorators, enum values, type parameters and type arguments. */
  readonly extras?: readonly AstNode[];
}

export interface AstIdentifier extends AstBase { readonly kind: 'Identifier'; readonly text: string; }
export interface AstStringLiteral extends AstBase { readonly kind: 'StringLiteral'; readonly text: string; }
export interface AstTemplateSpan { readonly expression: AstExpression; readonly literal: AstStringLiteral; }
export interface AstTemplateExpression extends AstBase { readonly kind: 'TemplateExpression'; readonly head: AstStringLiteral; readonly templateSpans: readonly AstTemplateSpan[]; }
export interface AstRegexLiteral extends AstBase { readonly kind: 'RegularExpressionLiteral'; readonly text: string; }
export interface AstKeywordLiteral extends AstBase { readonly kind: 'KeywordLiteral'; readonly keyword: 'true' | 'false' | 'null' | 'undefined' | 'this' | 'super' | 'import' | 'number' | 'other'; /** The value of a number literal. */ readonly text?: string; }

export type AstPropertyName = AstIdentifier | AstStringLiteral | AstComputedPropertyName;
export interface AstComputedPropertyName extends AstBase { readonly kind: 'ComputedPropertyName'; readonly expression: AstExpression; }

export type AstBindingName = AstIdentifier | AstObjectBindingPattern | AstArrayBindingPattern;
export interface AstBindingElement extends AstBase {
  readonly kind: 'BindingElement';
  readonly dotDotDot: boolean;
  readonly propertyName?: AstPropertyName;
  readonly name: AstBindingName;
  readonly initializer?: AstExpression;
}
export interface AstOmittedExpression extends AstBase { readonly kind: 'OmittedExpression'; }
export interface AstObjectBindingPattern extends AstBase { readonly kind: 'ObjectBindingPattern'; readonly elements: readonly AstBindingElement[]; }
export interface AstArrayBindingPattern extends AstBase { readonly kind: 'ArrayBindingPattern'; readonly elements: readonly (AstBindingElement | AstOmittedExpression)[]; }

export interface AstParameterDeclaration extends AstBase {
  readonly kind: 'ParameterDeclaration';
  readonly dotDotDot: boolean;
  readonly name: AstBindingName;
  readonly type?: AstTypeNode;
  readonly initializer?: AstExpression;
}

export interface AstVariableDeclaration extends AstBase {
  readonly kind: 'VariableDeclaration';
  readonly name: AstBindingName;
  readonly type?: AstTypeNode;
  readonly initializer?: AstExpression;
}
export interface AstVariableDeclarationList extends AstBase {
  readonly kind: 'VariableDeclarationList';
  readonly flag: 'var' | 'let' | 'const';
  readonly declarations: readonly AstVariableDeclaration[];
}

export interface AstImportSpecifierNode extends AstBase { readonly kind: 'ImportSpecifier'; readonly isTypeOnly: boolean; readonly propertyName?: AstIdentifier; readonly name: AstIdentifier; }
export interface AstImportDeclaration extends AstBase {
  readonly kind: 'ImportDeclaration';
  /** True for `import type` and for a clause whose specifiers all say `type`. */
  readonly isTypeOnly: boolean;
  readonly defaultName?: AstIdentifier;
  readonly namespaceName?: AstIdentifier;
  readonly namedImports?: readonly AstImportSpecifierNode[];
  readonly moduleSpecifier?: AstStringLiteral;
}
export interface AstImportEqualsDeclaration extends AstBase {
  readonly kind: 'ImportEqualsDeclaration';
  readonly isExport: boolean;
  readonly isTypeOnly: boolean;
  readonly name: AstIdentifier;
  readonly moduleSpecifier?: AstStringLiteral;
  /** `Bun.spawn` in `import run = Bun.spawn`. */
  readonly reference?: AstExpression;
}
export interface AstExportSpecifierNode extends AstBase { readonly kind: 'ExportSpecifier'; readonly isTypeOnly: boolean; readonly propertyName?: AstIdentifier; readonly name: AstIdentifier; }
export interface AstExportDeclaration extends AstBase {
  readonly kind: 'ExportDeclaration';
  readonly isTypeOnly: boolean;
  readonly exportClause?: readonly AstExportSpecifierNode[];
  readonly namespaceExport?: AstIdentifier;
  readonly moduleSpecifier?: AstStringLiteral;
}
export interface AstExportAssignment extends AstBase { readonly kind: 'ExportAssignment'; readonly isExportEquals: boolean; readonly expression: AstExpression; }

export interface AstBlock extends AstBase { readonly kind: 'Block'; readonly statements: readonly AstStatement[]; }
export interface AstEmptyStatement extends AstBase { readonly kind: 'EmptyStatement'; }
export interface AstExpressionStatement extends AstBase { readonly kind: 'ExpressionStatement'; readonly expression: AstExpression; }
export interface AstReturnStatement extends AstBase { readonly kind: 'ReturnStatement'; readonly expression?: AstExpression; }
export interface AstThrowStatement extends AstBase { readonly kind: 'ThrowStatement'; readonly expression?: AstExpression; }
export interface AstBreakStatement extends AstBase { readonly kind: 'BreakStatement'; readonly label?: AstIdentifier; }
export interface AstContinueStatement extends AstBase { readonly kind: 'ContinueStatement'; readonly label?: AstIdentifier; }
export interface AstLabeledStatement extends AstBase { readonly kind: 'LabeledStatement'; readonly label: AstIdentifier; readonly statement: AstStatement; }
export interface AstIfStatement extends AstBase { readonly kind: 'IfStatement'; readonly expression: AstExpression; readonly thenStatement: AstStatement; readonly elseStatement?: AstStatement; }
export interface AstCaseClause extends AstBase { readonly kind: 'CaseClause'; readonly expression: AstExpression; readonly statements: readonly AstStatement[]; }
export interface AstDefaultClause extends AstBase { readonly kind: 'DefaultClause'; readonly statements: readonly AstStatement[]; }
export interface AstSwitchStatement extends AstBase { readonly kind: 'SwitchStatement'; readonly expression: AstExpression; readonly clauses: readonly (AstCaseClause | AstDefaultClause)[]; }
export interface AstWhileStatement extends AstBase { readonly kind: 'WhileStatement'; readonly expression: AstExpression; readonly statement: AstStatement; }
export interface AstDoStatement extends AstBase { readonly kind: 'DoStatement'; readonly statement: AstStatement; readonly expression: AstExpression; }
export interface AstForStatement extends AstBase {
  readonly kind: 'ForStatement';
  readonly initializer?: AstVariableDeclarationList | AstExpression;
  readonly condition?: AstExpression;
  readonly incrementor?: AstExpression;
  readonly statement: AstStatement;
}
export interface AstForInStatement extends AstBase {
  readonly kind: 'ForInStatement';
  readonly initializer: AstVariableDeclarationList | AstExpression;
  readonly expression: AstExpression;
  readonly statement: AstStatement;
}
export interface AstForOfStatement extends AstBase {
  readonly kind: 'ForOfStatement';
  readonly await: boolean;
  readonly initializer: AstVariableDeclarationList | AstExpression;
  readonly expression: AstExpression;
  readonly statement: AstStatement;
}
export interface AstCatchClause extends AstBase { readonly kind: 'CatchClause'; readonly variableDeclaration?: AstVariableDeclaration; readonly block: AstBlock; }
export interface AstTryStatement extends AstBase { readonly kind: 'TryStatement'; readonly tryBlock: AstBlock; readonly catchClause?: AstCatchClause; readonly finallyBlock?: AstBlock; }
export interface AstWithStatement extends AstBase { readonly kind: 'WithStatement'; readonly expression: AstExpression; readonly statement: AstStatement; }
export interface AstVariableStatement extends AstBase {
  readonly kind: 'VariableStatement';
  readonly isExport: boolean;
  readonly isDeclare: boolean;
  readonly declarationList: AstVariableDeclarationList;
}
export interface AstFunctionDeclaration extends AstBase {
  readonly kind: 'FunctionDeclaration';
  readonly isExport: boolean;
  readonly isDeclare: boolean;
  readonly name?: AstIdentifier;
  readonly parameters: readonly AstParameterDeclaration[];
  readonly returnType?: AstTypeNode;
  readonly body?: AstBlock;
}
export interface AstMethodDeclaration extends AstBase {
  readonly kind: 'MethodDeclaration';
  readonly name: AstPropertyName;
  readonly parameters: readonly AstParameterDeclaration[];
  readonly returnType?: AstTypeNode;
  readonly body?: AstBlock;
}
export interface AstConstructorDeclaration extends AstBase {
  readonly kind: 'ConstructorDeclaration';
  readonly parameters: readonly AstParameterDeclaration[];
  readonly body?: AstBlock;
}
export interface AstPropertyDeclaration extends AstBase {
  readonly kind: 'PropertyDeclaration';
  readonly name: AstPropertyName;
  readonly type?: AstTypeNode;
  readonly initializer?: AstExpression;
}
export interface AstClassDeclaration extends AstBase {
  readonly kind: 'ClassDeclaration';
  readonly isExport: boolean;
  readonly isDeclare: boolean;
  readonly name?: AstIdentifier;
  readonly members: readonly (AstMethodDeclaration | AstConstructorDeclaration | AstPropertyDeclaration | AstBlock)[];
}
export interface AstPropertySignature extends AstBase {
  readonly kind: 'PropertySignature';
  readonly name: AstPropertyName;
  readonly type?: AstTypeNode;
}
export interface AstInterfaceDeclaration extends AstBase {
  readonly kind: 'InterfaceDeclaration';
  readonly isExport: boolean;
  readonly isDeclare: boolean;
  readonly name: AstIdentifier;
  readonly heritageTypes: readonly AstExpression[];
  readonly members: readonly AstPropertySignature[];
}
export interface AstTypeAliasDeclaration extends AstBase {
  readonly kind: 'TypeAliasDeclaration';
  readonly isExport: boolean;
  readonly isDeclare: boolean;
  readonly name: AstIdentifier;
  readonly type: AstTypeNode;
}
export interface AstEnumDeclaration extends AstBase {
  readonly kind: 'EnumDeclaration';
  readonly isExport: boolean;
  readonly isDeclare: boolean;
  readonly name: AstIdentifier;
}
export interface AstModuleDeclaration extends AstBase {
  readonly kind: 'ModuleDeclaration';
  readonly isExport: boolean;
  readonly isDeclare: boolean;
  readonly name: AstIdentifier | AstStringLiteral;
  readonly body?: AstBlock | AstModuleDeclaration;
}

export type AstStatement =
  | AstBlock | AstEmptyStatement | AstExpressionStatement | AstReturnStatement | AstThrowStatement
  | AstBreakStatement | AstContinueStatement | AstLabeledStatement | AstIfStatement | AstSwitchStatement
  | AstWhileStatement | AstDoStatement | AstForStatement | AstForInStatement | AstForOfStatement
  | AstTryStatement | AstWithStatement | AstVariableStatement | AstFunctionDeclaration | AstClassDeclaration
  | AstInterfaceDeclaration | AstTypeAliasDeclaration | AstEnumDeclaration | AstModuleDeclaration
  | AstImportDeclaration | AstImportEqualsDeclaration | AstExportDeclaration | AstExportAssignment;

export interface AstPropertyAssignment extends AstBase { readonly kind: 'PropertyAssignment'; readonly name: AstPropertyName; readonly initializer: AstExpression; }
export interface AstShorthandPropertyAssignment extends AstBase { readonly kind: 'ShorthandPropertyAssignment'; readonly name: AstIdentifier; readonly objectAssignmentInitializer?: AstExpression; }
export interface AstSpreadAssignment extends AstBase { readonly kind: 'SpreadAssignment'; readonly expression: AstExpression; }
export type AstObjectProperty = AstPropertyAssignment | AstShorthandPropertyAssignment | AstSpreadAssignment | AstMethodDeclaration;
export interface AstObjectLiteralExpression extends AstBase { readonly kind: 'ObjectLiteralExpression'; readonly properties: readonly AstObjectProperty[]; }
export interface AstArrayLiteralExpression extends AstBase { readonly kind: 'ArrayLiteralExpression'; readonly elements: readonly (AstExpression | AstOmittedExpression)[]; }
export interface AstParenthesizedExpression extends AstBase { readonly kind: 'ParenthesizedExpression'; readonly expression: AstExpression; }
export interface AstAsExpression extends AstBase { readonly kind: 'AsExpression'; readonly expression: AstExpression; readonly type: AstTypeNode; }
export interface AstSatisfiesExpression extends AstBase { readonly kind: 'SatisfiesExpression'; readonly expression: AstExpression; readonly type: AstTypeNode; }
export interface AstNonNullExpression extends AstBase { readonly kind: 'NonNullExpression'; readonly expression: AstExpression; }
export interface AstTypeAssertion extends AstBase { readonly kind: 'TypeAssertion'; readonly type: AstTypeNode; readonly expression: AstExpression; }
export interface AstAwaitExpression extends AstBase { readonly kind: 'AwaitExpression'; readonly expression: AstExpression; }
export interface AstYieldExpression extends AstBase { readonly kind: 'YieldExpression'; readonly expression?: AstExpression; }
export interface AstPrefixUnaryExpression extends AstBase { readonly kind: 'PrefixUnaryExpression'; readonly operator: string; readonly operand: AstExpression; }
export interface AstPostfixUnaryExpression extends AstBase { readonly kind: 'PostfixUnaryExpression'; readonly operator: string; readonly operand: AstExpression; }
export interface AstBinaryExpression extends AstBase { readonly kind: 'BinaryExpression'; readonly operator: string; readonly left: AstExpression; readonly right: AstExpression; }
export interface AstConditionalExpression extends AstBase { readonly kind: 'ConditionalExpression'; readonly condition: AstExpression; readonly whenTrue: AstExpression; readonly whenFalse: AstExpression; }
export interface AstCallExpression extends AstBase { readonly kind: 'CallExpression'; readonly expression: AstExpression; readonly arguments: readonly AstExpression[]; /** `f?.()` */ readonly optional: boolean; }
export interface AstNewExpression extends AstBase { readonly kind: 'NewExpression'; readonly expression: AstExpression; readonly arguments: readonly AstExpression[]; }
export interface AstTaggedTemplateExpression extends AstBase { readonly kind: 'TaggedTemplateExpression'; readonly tag: AstExpression; readonly template: AstStringLiteral | AstTemplateExpression; }
export interface AstPropertyAccessExpression extends AstBase { readonly kind: 'PropertyAccessExpression'; readonly expression: AstExpression; readonly name: AstIdentifier; }
export interface AstElementAccessExpression extends AstBase { readonly kind: 'ElementAccessExpression'; readonly expression: AstExpression; readonly argumentExpression: AstExpression; /** `a?.[b]` */ readonly optional: boolean; }
export interface AstSpreadElement extends AstBase { readonly kind: 'SpreadElement'; readonly expression: AstExpression; }
export interface AstFunctionExpression extends AstBase { readonly kind: 'FunctionExpression'; readonly name?: AstIdentifier; readonly parameters: readonly AstParameterDeclaration[]; readonly returnType?: AstTypeNode; readonly body: AstBlock; }
export interface AstArrowFunction extends AstBase { readonly kind: 'ArrowFunction'; readonly parameters: readonly AstParameterDeclaration[]; readonly returnType?: AstTypeNode; readonly body: AstBlock | AstExpression; }
export interface AstClassExpression extends AstBase { readonly kind: 'ClassExpression'; readonly name?: AstIdentifier; readonly members: readonly (AstMethodDeclaration | AstConstructorDeclaration | AstPropertyDeclaration | AstBlock)[]; }
export interface AstJsxElement extends AstBase { readonly kind: 'JsxElement'; readonly children: readonly AstExpression[]; }

export type AstExpression =
  | AstIdentifier | AstStringLiteral | AstTemplateExpression | AstRegexLiteral | AstKeywordLiteral
  | AstObjectLiteralExpression | AstArrayLiteralExpression | AstParenthesizedExpression
  | AstAsExpression | AstSatisfiesExpression | AstNonNullExpression | AstTypeAssertion
  | AstAwaitExpression | AstYieldExpression | AstPrefixUnaryExpression | AstPostfixUnaryExpression
  | AstBinaryExpression | AstConditionalExpression | AstCallExpression | AstNewExpression
  | AstTaggedTemplateExpression | AstPropertyAccessExpression | AstElementAccessExpression
  | AstSpreadElement | AstOmittedExpression | AstFunctionExpression | AstArrowFunction
  | AstClassExpression | AstJsxElement;

export interface AstQualifiedName extends AstBase { readonly kind: 'QualifiedName'; readonly left: AstEntityName; readonly right: AstIdentifier; }
export type AstEntityName = AstIdentifier | AstQualifiedName;
export interface AstTypeReferenceNode extends AstBase { readonly kind: 'TypeReferenceNode'; readonly typeName: AstEntityName; readonly typeArguments?: readonly AstTypeNode[]; }
export interface AstTypeQueryNode extends AstBase { readonly kind: 'TypeQueryNode'; readonly exprName: AstEntityName; }
export interface AstLiteralTypeNode extends AstBase { readonly kind: 'LiteralTypeNode'; readonly literal: AstStringLiteral | AstKeywordLiteral; }
export interface AstParenthesizedTypeNode extends AstBase { readonly kind: 'ParenthesizedTypeNode'; readonly type: AstTypeNode; }
export interface AstUnionOrIntersectionTypeNode extends AstBase { readonly kind: 'UnionOrIntersectionTypeNode'; readonly types: readonly AstTypeNode[]; }
export interface AstIndexedAccessTypeNode extends AstBase { readonly kind: 'IndexedAccessTypeNode'; readonly objectType: AstTypeNode; readonly indexType: AstTypeNode; }
export interface AstTypeLiteralNode extends AstBase { readonly kind: 'TypeLiteralNode'; readonly members: readonly AstPropertySignature[]; }
export interface AstImportTypeNode extends AstBase { readonly kind: 'ImportTypeNode'; readonly argument: AstTypeNode; readonly qualifier?: AstEntityName; readonly isTypeOf: boolean; }
export interface AstOtherTypeNode extends AstBase { readonly kind: 'OtherTypeNode'; readonly children: readonly AstTypeNode[]; }

export type AstTypeNode =
  | AstTypeReferenceNode | AstTypeQueryNode | AstLiteralTypeNode | AstParenthesizedTypeNode
  | AstUnionOrIntersectionTypeNode | AstIndexedAccessTypeNode | AstTypeLiteralNode
  | AstImportTypeNode | AstOtherTypeNode;

export interface AstSourceFile extends AstBase {
  readonly kind: 'SourceFile';
  readonly fileName: string;
  readonly text: string;
  readonly statements: readonly AstStatement[];
}

export type AstNode =
  | AstSourceFile | AstStatement | AstExpression | AstTypeNode | AstBindingElement | AstObjectBindingPattern
  | AstArrayBindingPattern | AstParameterDeclaration | AstVariableDeclaration | AstVariableDeclarationList
  | AstCaseClause | AstDefaultClause | AstCatchClause | AstMethodDeclaration | AstConstructorDeclaration | AstPropertyDeclaration
  | AstPropertySignature | AstPropertyAssignment | AstShorthandPropertyAssignment | AstSpreadAssignment
  | AstComputedPropertyName | AstImportSpecifierNode | AstExportSpecifierNode | AstQualifiedName;

export function forEachChild(node: AstNode, callback: (child: AstNode) => void): void {
  if (node.extras) for (const extra of node.extras) callback(extra);
  switch (node.kind) {
    case 'SourceFile':
    case 'Block':
      for (const s of node.statements) callback(s);
      break;
    case 'ExpressionStatement':
    case 'ThrowStatement':
    case 'ReturnStatement':
    case 'ExportAssignment':
    case 'ParenthesizedExpression':
    case 'NonNullExpression':
    case 'AwaitExpression':
    case 'YieldExpression':
    case 'SpreadElement':
    case 'SpreadAssignment':
    case 'ComputedPropertyName':
      if (node.expression) callback(node.expression);
      break;
    case 'LabeledStatement':
      callback(node.label);
      callback(node.statement);
      break;
    case 'IfStatement':
      callback(node.expression);
      callback(node.thenStatement);
      if (node.elseStatement) callback(node.elseStatement);
      break;
    case 'SwitchStatement':
      callback(node.expression);
      for (const c of node.clauses) callback(c);
      break;
    case 'CaseClause':
      callback(node.expression);
      for (const s of node.statements) callback(s);
      break;
    case 'DefaultClause':
      for (const s of node.statements) callback(s);
      break;
    case 'WhileStatement':
    case 'WithStatement':
      callback(node.expression);
      callback(node.statement);
      break;
    case 'DoStatement':
      callback(node.statement);
      callback(node.expression);
      break;
    case 'ForStatement':
      if (node.initializer) callback(node.initializer);
      if (node.condition) callback(node.condition);
      if (node.incrementor) callback(node.incrementor);
      callback(node.statement);
      break;
    case 'ForInStatement':
    case 'ForOfStatement':
      callback(node.initializer);
      callback(node.expression);
      callback(node.statement);
      break;
    case 'TryStatement':
      callback(node.tryBlock);
      if (node.catchClause) callback(node.catchClause);
      if (node.finallyBlock) callback(node.finallyBlock);
      break;
    case 'CatchClause':
      if (node.variableDeclaration) callback(node.variableDeclaration);
      callback(node.block);
      break;
    case 'VariableStatement':
      callback(node.declarationList);
      break;
    case 'VariableDeclarationList':
      for (const d of node.declarations) callback(d);
      break;
    case 'VariableDeclaration':
    case 'ParameterDeclaration':
      callback(node.name);
      if (node.type) callback(node.type);
      if (node.initializer) callback(node.initializer);
      break;
    case 'BindingElement':
      if (node.propertyName) callback(node.propertyName);
      callback(node.name);
      if (node.initializer) callback(node.initializer);
      break;
    case 'ObjectBindingPattern':
    case 'ArrayBindingPattern':
      for (const el of node.elements) callback(el);
      break;
    case 'FunctionDeclaration':
    case 'FunctionExpression':
    case 'MethodDeclaration':
      if (node.name) callback(node.name);
      for (const p of node.parameters) callback(p);
      if (node.returnType) callback(node.returnType);
      if (node.body) callback(node.body);
      break;
    case 'ConstructorDeclaration':
      for (const p of node.parameters) callback(p);
      if (node.body) callback(node.body);
      break;
    case 'ArrowFunction':
      for (const p of node.parameters) callback(p);
      if (node.returnType) callback(node.returnType);
      callback(node.body);
      break;
    case 'ClassDeclaration':
    case 'ClassExpression':
      if (node.name) callback(node.name);
      for (const m of node.members) callback(m);
      break;
    case 'PropertyDeclaration':
      callback(node.name);
      if (node.type) callback(node.type);
      if (node.initializer) callback(node.initializer);
      break;
    case 'InterfaceDeclaration':
      callback(node.name);
      for (const h of node.heritageTypes) callback(h);
      for (const m of node.members) callback(m);
      break;
    case 'PropertySignature':
      callback(node.name);
      if (node.type) callback(node.type);
      break;
    case 'TypeAliasDeclaration':
      callback(node.name);
      callback(node.type);
      break;
    case 'EnumDeclaration':
      callback(node.name);
      break;
    case 'ModuleDeclaration':
      callback(node.name);
      if (node.body) callback(node.body);
      break;
    case 'ImportDeclaration':
      if (node.defaultName) callback(node.defaultName);
      if (node.namespaceName) callback(node.namespaceName);
      if (node.namedImports) for (const spec of node.namedImports) callback(spec);
      if (node.moduleSpecifier) callback(node.moduleSpecifier);
      break;
    case 'ImportSpecifier':
    case 'ExportSpecifier':
      if (node.propertyName) callback(node.propertyName);
      callback(node.name);
      break;
    case 'ImportEqualsDeclaration':
      callback(node.name);
      if (node.moduleSpecifier) callback(node.moduleSpecifier);
      if (node.reference) callback(node.reference);
      break;
    case 'ExportDeclaration':
      if (node.exportClause) for (const spec of node.exportClause) callback(spec);
      if (node.namespaceExport) callback(node.namespaceExport);
      if (node.moduleSpecifier) callback(node.moduleSpecifier);
      break;
    case 'ObjectLiteralExpression':
      for (const p of node.properties) callback(p);
      break;
    case 'PropertyAssignment':
      callback(node.name);
      callback(node.initializer);
      break;
    case 'ShorthandPropertyAssignment':
      callback(node.name);
      if (node.objectAssignmentInitializer) callback(node.objectAssignmentInitializer);
      break;
    case 'ArrayLiteralExpression':
      for (const el of node.elements) callback(el);
      break;
    case 'TemplateExpression':
      callback(node.head);
      for (const sp of node.templateSpans) {
        callback(sp.expression);
        callback(sp.literal);
      }
      break;
    case 'AsExpression':
    case 'SatisfiesExpression':
    case 'TypeAssertion':
      callback(node.expression);
      callback(node.type);
      break;
    case 'PrefixUnaryExpression':
    case 'PostfixUnaryExpression':
      callback(node.operand);
      break;
    case 'BinaryExpression':
      callback(node.left);
      callback(node.right);
      break;
    case 'ConditionalExpression':
      callback(node.condition);
      callback(node.whenTrue);
      callback(node.whenFalse);
      break;
    case 'CallExpression':
    case 'NewExpression':
      callback(node.expression);
      for (const arg of node.arguments) callback(arg);
      break;
    case 'TaggedTemplateExpression':
      callback(node.tag);
      callback(node.template);
      break;
    case 'PropertyAccessExpression':
      callback(node.expression);
      callback(node.name);
      break;
    case 'ElementAccessExpression':
      callback(node.expression);
      callback(node.argumentExpression);
      break;
    case 'JsxElement':
      for (const c of node.children) callback(c);
      break;
    case 'QualifiedName':
      callback(node.left);
      callback(node.right);
      break;
    case 'TypeReferenceNode':
      callback(node.typeName);
      if (node.typeArguments) for (const a of node.typeArguments) callback(a);
      break;
    case 'TypeQueryNode':
      callback(node.exprName);
      break;
    case 'LiteralTypeNode':
      callback(node.literal);
      break;
    case 'ParenthesizedTypeNode':
      callback(node.type);
      break;
    case 'UnionOrIntersectionTypeNode':
      for (const t of node.types) callback(t);
      break;
    case 'IndexedAccessTypeNode':
      callback(node.objectType);
      callback(node.indexType);
      break;
    case 'TypeLiteralNode':
      for (const m of node.members) callback(m);
      break;
    case 'ImportTypeNode':
      callback(node.argument);
      if (node.qualifier) callback(node.qualifier);
      break;
    case 'OtherTypeNode':
      for (const c of node.children) callback(c);
      break;
    default:
      break;
  }
}

export function visitAst(node: AstNode, callback: (node: AstNode) => void): void {
  callback(node);
  forEachChild(node, (child) => visitAst(child, callback));
}

export function linkParents(node: AstNode, parent: AstNode | undefined): void {
  node.parent = parent;
  forEachChild(node, (child) => linkParents(child, node));
}

const ASSIGNMENT_OPS = new Set([
  '=', '+=', '-=', '*=', '/=', '%=', '**=', '<<=', '>>=', '>>>=', '&=', '^=', '|=', '&&=', '||=', '??=',
]);

// ---------- Shared AST Helpers for Boundary Checks ----------

export function bindingNamesFromAst(name: AstBindingName): string[] {
  if (name.kind === 'Identifier') return name.text ? [name.text] : [];
  if (name.kind === 'ObjectBindingPattern') return name.elements.flatMap((el) => bindingNamesFromAst(el.name));
  if (name.kind === 'ArrayBindingPattern') return name.elements.flatMap((el) => el.kind === 'OmittedExpression' ? [] : bindingNamesFromAst(el.name));
  return [];
}

export function declarationNamesFromAst(node: AstNode): string[] {
  if (node.kind === 'VariableDeclaration') return bindingNamesFromAst(node.name);
  if (
    node.kind === 'FunctionDeclaration' ||
    node.kind === 'ClassDeclaration' ||
    node.kind === 'InterfaceDeclaration' ||
    node.kind === 'TypeAliasDeclaration' ||
    node.kind === 'EnumDeclaration'
  ) {
    return node.name?.text ? [node.name.text] : [];
  }
  if (node.kind === 'MethodDeclaration') {
    if (node.name.kind === 'Identifier' || node.name.kind === 'StringLiteral') return [node.name.text];
    return [node.parent ? '' : ''].filter(Boolean);
  }
  return [];
}

export function callNameFromAst(node: AstExpression): string | null {
  if (node.kind === 'Identifier') return node.text;
  if (node.kind === 'KeywordLiteral' && node.keyword === 'import') return 'import';
  if (node.kind !== 'PropertyAccessExpression') return null;
  const receiver = callNameFromAst(node.expression);
  return receiver ? `${receiver}.${node.name.text}` : node.name.text;
}

export function astImportSpecifier(node: AstNode): string | null {
  if ((node.kind === 'ImportDeclaration' || node.kind === 'ExportDeclaration') && node.moduleSpecifier) {
    return node.moduleSpecifier.text;
  }
  if (node.kind === 'ImportEqualsDeclaration' && node.moduleSpecifier) {
    return node.moduleSpecifier.text;
  }
  return null;
}

function isAssignedAstIdentifier(identifier: AstIdentifier): boolean {
  let target: AstNode = identifier;
  while (target.parent) {
    const parent: AstNode = target.parent;
    if (parent.kind === 'PropertyAssignment') {
      if (parent.initializer !== target) return false;
      target = parent;
      continue;
    }
    if (parent.kind === 'BinaryExpression') {
      return parent.left === target && ASSIGNMENT_OPS.has(parent.operator);
    }
    if (parent.kind === 'PrefixUnaryExpression' || parent.kind === 'PostfixUnaryExpression') {
      return parent.operator === '++' || parent.operator === '--';
    }
    if (parent.kind === 'ForInStatement' || parent.kind === 'ForOfStatement') {
      return parent.initializer === target;
    }
    if (
      parent.kind === 'ParenthesizedExpression' ||
      parent.kind === 'ArrayLiteralExpression' ||
      parent.kind === 'ObjectLiteralExpression' ||
      parent.kind === 'SpreadElement' ||
      parent.kind === 'SpreadAssignment' ||
      parent.kind === 'ShorthandPropertyAssignment' ||
      parent.kind === 'NonNullExpression'
    ) {
      target = parent;
      continue;
    }
    return false;
  }
  return false;
}

function resolveTopLevelConstBinding(scopeNode: AstNode, name: string): AstVariableDeclaration | null {
  let crossedFn = false;
  for (let cur: AstNode | undefined = scopeNode; cur; cur = cur.parent) {
    if (cur.kind === 'FunctionDeclaration' || cur.kind === 'FunctionExpression' || cur.kind === 'ArrowFunction' || cur.kind === 'MethodDeclaration') {
      for (const p of cur.parameters) {
        if (bindingNamesFromAst(p.name).includes(name)) return null;
      }
      if (cur.kind === 'FunctionExpression' && cur.name?.text === name) return null;
      crossedFn = true;
    }
    if (cur.kind === 'CatchClause' && cur.variableDeclaration && bindingNamesFromAst(cur.variableDeclaration.name).includes(name)) return null;
    if ((cur.kind === 'ForStatement' || cur.kind === 'ForInStatement' || cur.kind === 'ForOfStatement')
      && cur.initializer && cur.initializer.kind === 'VariableDeclarationList' && cur.initializer.flag !== 'var') {
      for (const d of cur.initializer.declarations) if (bindingNamesFromAst(d.name).includes(name)) return null;
    }
    if (cur.kind === 'Block' || cur.kind === 'CaseClause' || cur.kind === 'DefaultClause' || cur.kind === 'SourceFile') {
      const stmts = cur.statements;
      for (const s of stmts) {
        if (s.kind === 'VariableStatement' && s.declarationList.flag !== 'var') {
          for (const d of s.declarationList.declarations) {
            if (bindingNamesFromAst(d.name).includes(name)) {
              return cur.kind === 'SourceFile' && s.declarationList.flag === 'const' ? d : null;
            }
          }
        } else if ((s.kind === 'FunctionDeclaration' || s.kind === 'ClassDeclaration' || s.kind === 'EnumDeclaration') && s.name?.text === name) {
          return null;
        } else if (s.kind === 'ImportDeclaration') {
          if (s.defaultName?.text === name || s.namespaceName?.text === name || s.namedImports?.some((el) => el.name.text === name)) return null;
        } else if (s.kind === 'ImportEqualsDeclaration' && s.name.text === name) {
          return null;
        }
      }
    }
    // Check hoisted `var` in enclosing function/source
    if (cur.kind === 'FunctionDeclaration' || cur.kind === 'FunctionExpression' || cur.kind === 'ArrowFunction' || cur.kind === 'MethodDeclaration' || cur.kind === 'SourceFile') {
      let hasHoistedVar = false;
      const walkVar = (n: AstNode): void => {
        if (hasHoistedVar) return;
        if (n !== cur && (n.kind === 'FunctionDeclaration' || n.kind === 'FunctionExpression' || n.kind === 'ArrowFunction' || n.kind === 'MethodDeclaration')) return;
        if (n.kind === 'VariableDeclaration' && n.parent?.kind === 'VariableDeclarationList' && n.parent.flag === 'var') {
          if (bindingNamesFromAst(n.name).includes(name)) { hasHoistedVar = true; return; }
        }
        forEachChild(n, walkVar);
      };
      walkVar(cur);
      if (hasHoistedVar) return null;
    }
    void crossedFn;
  }
  return null;
}

export interface AstModuleReference {
  readonly node: AstNode;
  readonly specifier: string;
  readonly kind: ImportReferenceKind;
}

export interface AstModuleReferences {
  readonly resolved: readonly AstModuleReference[];
  readonly unresolvedLoads: readonly AstCallExpression[];
}

export function collectAstModuleReferences(source: AstSourceFile): AstModuleReferences {
  const resolved: AstModuleReference[] = [];
  const unresolvedLoads: AstCallExpression[] = [];

  const topConstCandidates = new Map<AstVariableDeclaration, string>();
  const topConstCountByName = new Map<string, number>();
  for (const stmt of source.statements) {
    if (stmt.kind !== 'VariableStatement' || stmt.declarationList.flag !== 'const') continue;
    for (const decl of stmt.declarationList.declarations) {
      if (decl.name.kind === 'Identifier') {
        topConstCountByName.set(decl.name.text, (topConstCountByName.get(decl.name.text) ?? 0) + 1);
        if (decl.initializer?.kind === 'StringLiteral') {
          topConstCandidates.set(decl, decl.initializer.text);
        }
      }
    }
  }

  visitAst(source, (node) => {
    const staticSpec = astImportSpecifier(node);
    if (staticSpec !== null) {
      const isTypeOnly = (node.kind === 'ImportDeclaration' || node.kind === 'ExportDeclaration' || node.kind === 'ImportEqualsDeclaration') && node.isTypeOnly;
      resolved.push({ node, specifier: staticSpec, kind: isTypeOnly ? 'type-import' : 'import-statement' });
      return;
    }
    if (node.kind === 'ImportTypeNode') {
      if (node.argument.kind === 'LiteralTypeNode' && node.argument.literal.kind === 'StringLiteral') {
        resolved.push({ node, specifier: node.argument.literal.text, kind: 'type-import' });
      }
      return;
    }
    if (node.kind !== 'CallExpression') return;
    const isDynamicImport = node.expression.kind === 'KeywordLiteral' && node.expression.keyword === 'import';
    const isRequire = node.expression.kind === 'Identifier' && node.expression.text === 'require';
    if (!isDynamicImport && !isRequire) return;
    const arg = node.arguments[0];
    if (arg && arg.kind === 'StringLiteral' && node.arguments.length === 1) {
      resolved.push({ node, specifier: arg.text, kind: isDynamicImport ? 'dynamic-import' : 'require-call' });
    } else if (arg && arg.kind === 'StringLiteral' && isRequire) {
      resolved.push({ node, specifier: arg.text, kind: 'require-call' });
    } else {
      unresolvedLoads.push(node);
    }
  });

  if (unresolvedLoads.length === 0 || topConstCandidates.size === 0) {
    return { resolved, unresolvedLoads };
  }

  // Check if any top-level const candidate is written anywhere via its own lexical binding.
  const candidateNames = new Set([...topConstCandidates.keys()].map((d) => (d.name as AstIdentifier).text));
  const writtenDecls = new Set<AstVariableDeclaration>();
  visitAst(source, (node) => {
    if (node.kind === 'Identifier' && candidateNames.has(node.text) && isAssignedAstIdentifier(node)) {
      const bound = resolveTopLevelConstBinding(node, node.text);
      if (bound) writtenDecls.add(bound);
    }
  });

  const stillUnresolved: AstCallExpression[] = [];
  for (const call of unresolvedLoads) {
    const isDynamicImport = call.expression.kind === 'KeywordLiteral' && call.expression.keyword === 'import';
    const arg = call.arguments[0];
    if (isDynamicImport && call.arguments.length === 1 && arg?.kind === 'Identifier') {
      const bound = resolveTopLevelConstBinding(call, arg.text);
      if (bound && !writtenDecls.has(bound) && topConstCountByName.get(arg.text) === 1) {
        const spec = topConstCandidates.get(bound);
        if (spec !== undefined) {
          resolved.push({ node: call, specifier: spec, kind: 'dynamic-import' });
          continue;
        }
      }
    }
    stillUnresolved.push(call);
  }

  return { resolved, unresolvedLoads: stillUnresolved };
}
