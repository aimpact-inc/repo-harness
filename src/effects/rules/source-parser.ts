/** Parses a source file with oxc and maps its tree to the `source-ast.ts` shape. */
import { parseSync, visitorKeys, type Argument, type ArrayAssignmentTarget, type AssignmentTarget, type AssignmentTargetMaybeDefault, type BindingPattern, type Class, type Decorator, type Expression, type Function as OxcFunction, type JSXElement, type JSXFragment, type JSXIdentifier, type JSXMemberExpression, type ModuleExportName, type ObjectAssignmentTarget, type ParamPattern, type ParseResult, type PropertyKey, type Span, type Statement, type Directive, type StringLiteral, type TemplateElement, type TSImportType, type TSImportTypeQualifier, type TSSignature, type TSType, type TSTypeName, type VariableDeclaration } from 'oxc-parser';
import {
  linkParents,
  type AstArrayBindingPattern,
  type AstBindingElement,
  type AstBindingName,
  type AstBlock,
  type AstClassDeclaration,
  type AstEntityName,
  type AstExportSpecifierNode,
  type AstExpression,
  type AstIdentifier,
  type AstImportTypeNode,
  type AstJsxElement,
  type AstNode,
  type AstObjectProperty,
  type AstOmittedExpression,
  type AstParameterDeclaration,
  type AstPropertyName,
  type AstPropertySignature,
  type AstSourceFile,
  type AstStatement,
  type AstStringLiteral,
  type AstTemplateExpression,
  type AstTypeNode,
  type AstVariableDeclarationList,
} from './source-ast';

interface Position { readonly start: number; readonly end: number; readonly line: number; readonly column: number; }
interface OxcNode extends Span { readonly type: string; }

/** The parser rejected the source. The position is one-based. */
export class SourceSyntaxError extends Error {
  readonly line: number;
  readonly column: number;
  constructor(message: string, line: number, column: number) { super(message); this.name = 'SourceSyntaxError'; this.line = line; this.column = column; }
}

const parserLanguage = (fileName: string): 'ts' | 'tsx' | 'jsx' => fileName.endsWith('.tsx') ? 'tsx' : /\.[cm]?ts$/u.test(fileName) ? 'ts' : 'jsx';
/** A `.js` file can be a module or a CommonJS script. */
const parserSourceTypes = (fileName: string): readonly ('module' | 'commonjs' | 'unambiguous')[] => /\.c[jt]s$/u.test(fileName) ? ['commonjs'] : /\.jsx?$/u.test(fileName) ? ['unambiguous', 'commonjs'] : ['module'];
/** The JSX factory gets such a name as a string, not as a reference. */
const INTRINSIC_JSX_NAME = /^[a-z]|-/u;
/** Bun accepts `>` and `}` in JSX text. The JSX grammar, and thus the parser, does not. */
const JSX_TEXT_ERROR = /^Unexpected token\. Did you mean `\{'[>}]'\}`/u;

function parseFile(fileName: string, text: string): ParseResult {
  let first: ParseResult | undefined;
  for (const sourceType of parserSourceTypes(fileName)) {
    let input = text;
    for (;;) {
      const result = parseSync(fileName, input, { lang: parserLanguage(fileName), sourceType, astType: 'ts' });
      const failure = result.errors.find((error) => error.severity === 'Error');
      if (!failure) return result;
      const at = failure.labels[0]?.start;
      if (at === undefined || !JSX_TEXT_ERROR.test(failure.message) || !/[>}]/u.test(input[at] ?? '')) { first ??= result; break; }
      // A space keeps each later offset.
      input = `${input.slice(0, at)} ${input.slice(at + 1)}`;
    }
  }
  return first!;
}

const isOxcNode = (value: unknown): value is OxcNode => typeof value === 'object' && value !== null && typeof (value as { type?: unknown }).type === 'string';

function lineStartsOf(text: string): readonly number[] {
  const starts = [0];
  for (const match of text.matchAll(/\r\n|[\n\r\u2028\u2029]/gu)) starts.push(match.index + match[0].length);
  return starts;
}

export function parseSourceAst(fileName: string, text: string): AstSourceFile {
  const lineStarts = lineStartsOf(text);
  // Neighbouring nodes share a line, so the search starts at the last answer.
  let lastLine = 0;
  const at = (start: number, end: number): Position => {
    if (lineStarts[lastLine]! > start || (lineStarts[lastLine + 1] ?? Infinity) <= start) {
      let low = 0;
      let high = lineStarts.length - 1;
      while (low < high) {
        const middle = (low + high + 1) >> 1;
        if (lineStarts[middle]! <= start) low = middle; else high = middle - 1;
      }
      lastLine = low;
    }
    return { start, end, line: lastLine + 1, column: start - lineStarts[lastLine]! + 1 };
  };
  const loc = (node: Span): Position => at(node.start, node.end);

  const parsed = parseFile(fileName, text);
  const failure = parsed.errors.find((error) => error.severity === 'Error');
  if (failure) {
    const where = at(failure.labels[0]?.start ?? 0, failure.labels[0]?.end ?? 0);
    throw new SourceSyntaxError(failure.message, where.line, where.column);
  }

  // ---------- Names and literals ----------
  const identifier = (node: Span, name: string): AstIdentifier => ({ kind: 'Identifier', text: name, ...loc(node) });
  const stringLiteral = (node: StringLiteral): AstStringLiteral => ({ kind: 'StringLiteral', text: node.value, ...loc(node) });
  const templateChunk = (node: TemplateElement): AstStringLiteral => ({ kind: 'StringLiteral', text: node.value.cooked ?? node.value.raw, ...loc(node) });
  const exportName = (node: ModuleExportName): AstIdentifier => identifier(node, node.type === 'Literal' ? node.value : node.name);
  const propertyName = (key: PropertyKey, computed: boolean): AstPropertyName => {
    if (computed) return { kind: 'ComputedPropertyName', expression: expression(key as Expression), ...loc(key) };
    if (key.type === 'Identifier') return identifier(key, key.name);
    if (key.type === 'PrivateIdentifier') return identifier(key, `#${key.name}`);
    return { kind: 'StringLiteral', text: key.type === 'Literal' ? String(key.value) : text.slice(key.start, key.end), ...loc(key) };
  };

  // ---------- Types ----------
  /** The outermost types below a node that this tree does not name. */
  const typesWithin = (node: unknown): AstTypeNode[] => {
    if (Array.isArray(node)) return node.flatMap(typesWithin);
    if (!isOxcNode(node)) return [];
    if (node.type.startsWith('TS') && (node.type.endsWith('Type') || node.type.endsWith('Keyword') || node.type === 'TSTypeReference' || node.type === 'TSTypeQuery' || node.type === 'TSTypeLiteral' || node.type === 'TSTypeOperator' || node.type === 'TSTypePredicate')) {
      return [typeNode(node as unknown as TSType)];
    }
    return childTypes(node);
  };
  const childTypes = (node: OxcNode): AstTypeNode[] =>
    (visitorKeys[node.type] ?? []).flatMap((key) => typesWithin((node as unknown as Record<string, unknown>)[key]));
  const entityName = (node: TSTypeName | TSImportTypeQualifier): AstEntityName => {
    if (node.type === 'TSQualifiedName') return { kind: 'QualifiedName', left: entityName(node.left), right: identifier(node.right, node.right.name), ...loc(node) };
    return identifier(node, node.type === 'ThisExpression' ? 'this' : node.name);
  };
  const importType = (node: TSImportType, isTypeOf: boolean, outer: Span = node): AstImportTypeNode => {
    const extras = typesWithin(node.typeArguments);
    return {
      kind: 'ImportTypeNode',
      argument: { kind: 'LiteralTypeNode', literal: stringLiteral(node.source), ...loc(node.source) },
      ...(node.qualifier ? { qualifier: entityName(node.qualifier) } : {}),
      isTypeOf, ...(extras.length > 0 ? { extras } : {}), ...loc(outer),
    };
  };
  const signatures = (members: readonly TSSignature[]): { readonly members: AstPropertySignature[]; readonly extras: AstTypeNode[] } => {
    const named: AstPropertySignature[] = [];
    const extras: AstTypeNode[] = [];
    for (const member of members) {
      if (member.type === 'TSPropertySignature') {
        named.push({ kind: 'PropertySignature', name: propertyName(member.key, member.computed), ...(member.typeAnnotation ? { type: typeNode(member.typeAnnotation.typeAnnotation) } : {}), ...loc(member) });
      } else extras.push(...childTypes(member));
    }
    return { members: named, extras };
  };
  const typeNode = (node: TSType): AstTypeNode => {
    const position = loc(node);
    const keyword = (name: 'true' | 'false' | 'null' | 'undefined' | 'this' | 'number'): AstTypeNode => ({ kind: 'LiteralTypeNode', literal: { kind: 'KeywordLiteral', keyword: name, ...position }, ...position });
    switch (node.type) {
      case 'TSTypeReference': {
        const typeArguments = node.typeArguments?.params.map(typeNode);
        return { kind: 'TypeReferenceNode', typeName: entityName(node.typeName), ...(typeArguments ? { typeArguments } : {}), ...position };
      }
      case 'TSTypeQuery': {
        if (node.exprName.type === 'TSImportType') return importType(node.exprName, true, node);
        const extras = typesWithin(node.typeArguments);
        return { kind: 'TypeQueryNode', exprName: entityName(node.exprName), ...(extras.length > 0 ? { extras } : {}), ...position };
      }
      case 'TSImportType': return importType(node, false);
      case 'TSLiteralType': {
        const { literal } = node;
        if (literal.type === 'TemplateLiteral') return { kind: 'LiteralTypeNode', literal: templateChunk(literal.quasis[0]!), ...position };
        if (literal.type !== 'Literal') return keyword('number');
        if (typeof literal.value === 'string') return { kind: 'LiteralTypeNode', literal: stringLiteral(literal as StringLiteral), ...position };
        return keyword(literal.value === true ? 'true' : literal.value === false ? 'false' : 'number');
      }
      case 'TSNullKeyword': return keyword('null');
      case 'TSUndefinedKeyword': return keyword('undefined');
      case 'TSThisType': return keyword('this');
      case 'TSParenthesizedType': return { kind: 'ParenthesizedTypeNode', type: typeNode(node.typeAnnotation), ...position };
      case 'TSUnionType':
      case 'TSIntersectionType': return { kind: 'UnionOrIntersectionTypeNode', types: node.types.map(typeNode), ...position };
      case 'TSIndexedAccessType': return { kind: 'IndexedAccessTypeNode', objectType: typeNode(node.objectType), indexType: typeNode(node.indexType), ...position };
      case 'TSTypeLiteral': return { kind: 'TypeLiteralNode', ...signatures(node.members), ...position };
      default: return { kind: 'OtherTypeNode', children: childTypes(node), ...position };
    }
  };

  // ---------- Bindings and parameters ----------
  const bindingName = (node: BindingPattern): AstBindingName => {
    switch (node.type) {
      case 'Identifier': return identifier(node, node.name);
      case 'ArrayPattern': {
        const elements: AstArrayBindingPattern['elements'] = node.elements.map((element): AstBindingElement | AstOmittedExpression =>
          element === null ? { kind: 'OmittedExpression', ...at(node.start, node.start) } : bindingElement(element, element));
        return { kind: 'ArrayBindingPattern', elements, ...loc(node) };
      }
      case 'ObjectPattern':
        return { kind: 'ObjectBindingPattern', elements: node.properties.map((property) => property.type === 'RestElement'
          ? bindingElement(property, property)
          : bindingElement(property.value, property, property.shorthand ? undefined : propertyName(property.key, property.computed))), ...loc(node) };
      default: throw new Error(`unexpected binding ${node.type}`);
    }
  };
  const bindingElement = (node: BindingPattern | { readonly type: 'RestElement'; readonly argument: BindingPattern }, outer: Span, name?: AstPropertyName): AstBindingElement => {
    const dotDotDot = node.type === 'RestElement';
    const target = node.type === 'RestElement' ? node.argument : node;
    const [inner, initializer] = target.type === 'AssignmentPattern' ? [target.left, target.right] : [target, null];
    return { kind: 'BindingElement', dotDotDot, ...(name ? { propertyName: name } : {}), name: bindingName(inner), ...(initializer ? { initializer: expression(initializer) } : {}), ...loc(outer) };
  };
  const parameter = (node: ParamPattern): AstParameterDeclaration => {
    const pattern = node.type === 'TSParameterProperty' ? node.parameter : node;
    const dotDotDot = pattern.type === 'RestElement';
    const target: BindingPattern = pattern.type === 'RestElement' ? pattern.argument : pattern;
    const [inner, initializer] = target.type === 'AssignmentPattern' ? [target.left, target.right] : [target, null];
    const annotation = pattern.typeAnnotation ?? inner.typeAnnotation;
    const extras = decorators(node.decorators);
    return {
      kind: 'ParameterDeclaration', dotDotDot, name: bindingName(inner),
      ...(annotation ? { type: typeNode(annotation.typeAnnotation) } : {}),
      ...(initializer ? { initializer: expression(initializer) } : {}),
      ...(extras.length > 0 ? { extras } : {}), ...loc(node),
    };
  };
  const decorators = (nodes: readonly Decorator[] | undefined): AstExpression[] => (nodes ?? []).map((node) => expression(node.expression));
  const variableList = (node: VariableDeclaration): AstVariableDeclarationList => ({
    kind: 'VariableDeclarationList',
    flag: node.kind === 'var' || node.kind === 'let' ? node.kind : 'const',
    declarations: node.declarations.map((declaration) => ({
      kind: 'VariableDeclaration' as const,
      name: bindingName(declaration.id),
      ...(declaration.id.typeAnnotation ? { type: typeNode(declaration.id.typeAnnotation.typeAnnotation) } : {}),
      ...(declaration.init ? { initializer: expression(declaration.init) } : {}),
      ...loc(declaration),
    })),
    ...loc(node),
  });

  // ---------- Functions and classes ----------
  const callable = (node: Pick<OxcFunction, 'params' | 'returnType' | 'typeParameters'>) => {
    const extras = typesWithin(node.typeParameters);
    return {
      parameters: node.params.map(parameter),
      ...(node.returnType ? { returnType: typeNode(node.returnType.typeAnnotation) } : {}),
      ...(extras.length > 0 ? { extras } : {}),
    };
  };
  const block = (node: Span & { readonly body: readonly (Statement | Directive)[] }): AstBlock => ({ kind: 'Block', statements: node.body.map((child) => statement(child)), ...loc(node) });
  const classParts = (node: Class): Pick<AstClassDeclaration, 'name' | 'members' | 'extras'> => {
    const extras: AstNode[] = [...decorators(node.decorators), ...typesWithin(node.typeParameters)];
    if (node.superClass) extras.push(expression(node.superClass));
    extras.push(...typesWithin(node.superTypeArguments), ...(node.implements ?? []).flatMap((item) => typesWithin(item.typeArguments)));
    const members: AstClassDeclaration['members'][number][] = [];
    for (const member of node.body.body) {
      if (member.type === 'StaticBlock') { members.push(block(member)); continue; }
      if (member.type === 'TSIndexSignature') { extras.push(...childTypes(member)); continue; }
      const own = decorators(member.decorators);
      if ('kind' in member) {
        const { extras: typeExtras = [], ...parts } = callable(member.value);
        const memberExtras = [...own, ...typeExtras];
        const rest = { ...parts, ...(member.value.body ? { body: block(member.value.body) } : {}), ...(memberExtras.length > 0 ? { extras: memberExtras } : {}), ...loc(member) };
        if (member.kind === 'constructor') { const { returnType: _none, ...constructorParts } = rest; members.push({ kind: 'ConstructorDeclaration', ...constructorParts }); }
        else members.push({ kind: 'MethodDeclaration', name: propertyName(member.key, member.computed), ...rest });
        continue;
      }
      members.push({
        kind: 'PropertyDeclaration', name: propertyName(member.key, member.computed),
        ...(member.typeAnnotation ? { type: typeNode(member.typeAnnotation.typeAnnotation) } : {}),
        ...(member.value ? { initializer: expression(member.value) } : {}),
        ...(own.length > 0 ? { extras: own } : {}), ...loc(member),
      });
    }
    return { ...(node.id ? { name: identifier(node.id, node.id.name) } : {}), members, ...(extras.length > 0 ? { extras } : {}) };
  };

  // ---------- Expressions ----------
  const templateExpression = (node: Span & { readonly quasis: readonly TemplateElement[]; readonly expressions: readonly Expression[] }): AstStringLiteral | AstTemplateExpression => {
    const head = templateChunk(node.quasis[0]!);
    if (node.expressions.length === 0) return { ...head, ...loc(node) };
    return { kind: 'TemplateExpression', head, templateSpans: node.expressions.map((child, index) => ({ expression: expression(child), literal: templateChunk(node.quasis[index + 1]!) })), ...loc(node) };
  };
  const argument = (node: Argument): AstExpression => node.type === 'SpreadElement' ? { kind: 'SpreadElement', expression: expression(node.argument), ...loc(node) } : expression(node);
  const withTypeArguments = (node: { readonly typeArguments?: unknown }): { extras?: AstTypeNode[] } => {
    const extras = typesWithin(node.typeArguments);
    return extras.length > 0 ? { extras } : {};
  };
  /** An assignment pattern has the literal shape here: `[a = 1] = b` is an array literal on the left of `=`. */
  const assignmentTarget = (node: AssignmentTargetMaybeDefault): AstExpression => {
    if (node.type === 'AssignmentPattern') return { kind: 'BinaryExpression', operator: '=', left: assignmentTarget(node.left), right: expression(node.right), ...loc(node) };
    if (node.type === 'ArrayPattern') return arrayTarget(node);
    if (node.type === 'ObjectPattern') return objectTarget(node);
    return expression(node);
  };
  const arrayTarget = (node: ArrayAssignmentTarget): AstExpression => ({
    kind: 'ArrayLiteralExpression',
    elements: node.elements.map((element): AstExpression => element === null ? { kind: 'OmittedExpression', ...at(node.start, node.start) }
      : element.type === 'RestElement' ? { kind: 'SpreadElement', expression: assignmentTarget(element.argument), ...loc(element) } : assignmentTarget(element)),
    ...loc(node),
  });
  const objectTarget = (node: ObjectAssignmentTarget): AstExpression => ({
    kind: 'ObjectLiteralExpression',
    properties: node.properties.map((property): AstObjectProperty => {
      if (property.type === 'RestElement') return { kind: 'SpreadAssignment', expression: assignmentTarget(property.argument), ...loc(property) };
      if (!property.shorthand) return { kind: 'PropertyAssignment', name: propertyName(property.key, property.computed), initializer: assignmentTarget(property.value), ...loc(property) };
      return {
        kind: 'ShorthandPropertyAssignment', name: identifier(property.key, property.key.name),
        ...(property.value.type === 'AssignmentPattern' ? { objectAssignmentInitializer: expression(property.value.right) } : {}), ...loc(property),
      };
    }),
    ...loc(node),
  });
  /** A component name is a runtime reference: `<Bun.spawn />` passes `Bun.spawn` to the JSX factory. */
  const jsxComponent = (node: JSXIdentifier | JSXMemberExpression): AstExpression => {
    if (node.type === 'JSXMemberExpression') return { kind: 'PropertyAccessExpression', expression: jsxComponent(node.object), name: identifier(node.property, node.property.name), ...loc(node) };
    return node.name === 'this' ? { kind: 'KeywordLiteral', keyword: 'this', ...loc(node) } : identifier(node, node.name);
  };
  const jsx = (node: JSXElement | JSXFragment): AstJsxElement => {
    const children: AstExpression[] = [];
    const add = (child: Expression | { readonly type: 'JSXEmptyExpression' }): void => { if (child.type !== 'JSXEmptyExpression') children.push(expression(child)); };
    if (node.type === 'JSXElement') {
      const { name } = node.openingElement;
      if (name.type === 'JSXMemberExpression' || (name.type === 'JSXIdentifier' && !INTRINSIC_JSX_NAME.test(name.name))) children.push(jsxComponent(name));
      for (const attribute of node.openingElement.attributes) {
        if (attribute.type === 'JSXSpreadAttribute') add(attribute.argument);
        else if (attribute.value?.type === 'JSXExpressionContainer') add(attribute.value.expression);
        else if (attribute.value?.type === 'JSXElement' || attribute.value?.type === 'JSXFragment') children.push(jsx(attribute.value));
      }
    }
    for (const child of node.children) {
      if (child.type === 'JSXExpressionContainer' || child.type === 'JSXSpreadChild') add(child.expression);
      else if (child.type === 'JSXElement' || child.type === 'JSXFragment') children.push(jsx(child));
    }
    return { kind: 'JsxElement', children, ...(node.type === 'JSXElement' ? withTypeArguments(node.openingElement) : {}), ...loc(node) };
  };
  const expression = (node: Expression): AstExpression => {
    const position = loc(node);
    switch (node.type) {
      case 'Identifier': return { kind: 'Identifier', text: node.name, ...position };
      case 'Literal':
        if (typeof node.value === 'string') return { kind: 'StringLiteral', text: node.value, ...position };
        if ('regex' in node) return { kind: 'RegularExpressionLiteral', text: text.slice(node.start, node.end), ...position };
        if (typeof node.value === 'boolean') return { kind: 'KeywordLiteral', keyword: node.value ? 'true' : 'false', ...position };
        return node.value === null && !('bigint' in node) ? { kind: 'KeywordLiteral', keyword: 'null', ...position } : { kind: 'KeywordLiteral', keyword: 'number', text: String(node.value), ...position };
      case 'TemplateLiteral': return templateExpression(node);
      case 'ThisExpression': return { kind: 'KeywordLiteral', keyword: 'this', ...position };
      case 'Super': return { kind: 'KeywordLiteral', keyword: 'super', ...position };
      case 'MetaProperty':
        return node.meta.name === 'import'
          ? { kind: 'PropertyAccessExpression', expression: { kind: 'KeywordLiteral', keyword: 'import', ...loc(node.meta) }, name: identifier(node.property, node.property.name), ...position }
          : { kind: 'KeywordLiteral', keyword: 'other', ...position };
      case 'ImportExpression':
        return {
          kind: 'CallExpression', expression: { kind: 'KeywordLiteral', keyword: 'import', ...at(node.start, node.start + 'import'.length) },
          arguments: [expression(node.source), ...(node.options ? [expression(node.options)] : [])], optional: false, ...position,
        };
      case 'CallExpression': return { kind: 'CallExpression', expression: expression(node.callee), arguments: node.arguments.map(argument), optional: node.optional, ...withTypeArguments(node), ...position };
      case 'NewExpression': return { kind: 'NewExpression', expression: expression(node.callee), arguments: node.arguments.map(argument), ...withTypeArguments(node), ...position };
      case 'MemberExpression':
        if (node.computed) return { kind: 'ElementAccessExpression', expression: expression(node.object), argumentExpression: expression(node.property), optional: node.optional, ...position };
        return { kind: 'PropertyAccessExpression', expression: expression(node.object), name: identifier(node.property, node.property.type === 'PrivateIdentifier' ? `#${node.property.name}` : node.property.name), ...position };
      case 'ChainExpression': return expression(node.expression);
      case 'ParenthesizedExpression': return { kind: 'ParenthesizedExpression', expression: expression(node.expression), ...position };
      case 'TaggedTemplateExpression': return { kind: 'TaggedTemplateExpression', tag: expression(node.tag), template: templateExpression(node.quasi), ...withTypeArguments(node), ...position };
      case 'ArrayExpression':
        return { kind: 'ArrayLiteralExpression', elements: node.elements.map((element): AstExpression => element === null ? { kind: 'OmittedExpression', ...at(node.start, node.start) } : argument(element)), ...position };
      case 'ObjectExpression':
        return {
          kind: 'ObjectLiteralExpression',
          properties: node.properties.map((property): AstObjectProperty => {
            if (property.type === 'SpreadElement') return { kind: 'SpreadAssignment', expression: expression(property.argument), ...loc(property) };
            if (property.shorthand && property.key.type === 'Identifier') return { kind: 'ShorthandPropertyAssignment', name: identifier(property.key, property.key.name), ...loc(property) };
            const name = propertyName(property.key, property.computed);
            if ((property.method || property.kind !== 'init') && property.value.type === 'FunctionExpression') {
              return { kind: 'MethodDeclaration', name, ...callable(property.value), ...(property.value.body ? { body: block(property.value.body) } : {}), ...loc(property) };
            }
            return { kind: 'PropertyAssignment', name, initializer: expression(property.value as Expression), ...loc(property) };
          }),
          ...position,
        };
      case 'FunctionExpression':
        return { kind: 'FunctionExpression', ...(node.id ? { name: identifier(node.id, node.id.name) } : {}), ...callable(node), body: block(node.body!), ...position };
      case 'ArrowFunctionExpression':
        return { kind: 'ArrowFunction', ...callable(node), body: node.body.type === 'BlockStatement' ? block(node.body) : expression(node.body), ...position };
      case 'ClassExpression': return { kind: 'ClassExpression', ...classParts(node), ...position };
      case 'AssignmentExpression': return { kind: 'BinaryExpression', operator: node.operator, left: assignmentTarget(node.left), right: expression(node.right), ...position };
      case 'BinaryExpression': return { kind: 'BinaryExpression', operator: node.operator, left: privateOr(node.left), right: expression(node.right), ...position };
      case 'LogicalExpression': return { kind: 'BinaryExpression', operator: node.operator, left: expression(node.left), right: expression(node.right), ...position };
      case 'SequenceExpression':
        return node.expressions.slice(1).reduce<AstExpression>((left, child) => ({ kind: 'BinaryExpression', operator: ',', left, right: expression(child), ...at(node.start, child.end) }), expression(node.expressions[0]!));
      case 'ConditionalExpression': return { kind: 'ConditionalExpression', condition: expression(node.test), whenTrue: expression(node.consequent), whenFalse: expression(node.alternate), ...position };
      case 'UnaryExpression': return { kind: 'PrefixUnaryExpression', operator: node.operator, operand: expression(node.argument), ...position };
      case 'UpdateExpression': return { kind: node.prefix ? 'PrefixUnaryExpression' : 'PostfixUnaryExpression', operator: node.operator, operand: expression(node.argument), ...position };
      case 'AwaitExpression': return { kind: 'AwaitExpression', expression: expression(node.argument), ...position };
      case 'YieldExpression': return { kind: 'YieldExpression', ...(node.argument ? { expression: expression(node.argument) } : {}), ...position };
      case 'TSAsExpression': return { kind: 'AsExpression', expression: expression(node.expression), type: typeNode(node.typeAnnotation), ...position };
      case 'TSSatisfiesExpression': return { kind: 'SatisfiesExpression', expression: expression(node.expression), type: typeNode(node.typeAnnotation), ...position };
      case 'TSTypeAssertion': return { kind: 'TypeAssertion', type: typeNode(node.typeAnnotation), expression: expression(node.expression), ...position };
      case 'TSNonNullExpression': return { kind: 'NonNullExpression', expression: expression(node.expression), ...position };
      case 'TSInstantiationExpression': return { kind: 'ParenthesizedExpression', expression: expression(node.expression), ...withTypeArguments(node), ...position };
      case 'JSXElement':
      case 'JSXFragment': return jsx(node);
      default: throw new Error(`unexpected expression ${node.type} in ${fileName}:${position.line}`);
    }
  };
  const privateOr = (node: Expression | { readonly type: 'PrivateIdentifier'; readonly name: string; readonly start: number; readonly end: number }): AstExpression =>
    node.type === 'PrivateIdentifier' ? identifier(node, `#${node.name}`) : expression(node);

  const qualifiedReference = (node: TSTypeName): AstExpression => {
    if (node.type !== 'TSQualifiedName') return node.type === 'ThisExpression' ? expression(node) : identifier(node, node.name);
    return { kind: 'PropertyAccessExpression', expression: qualifiedReference(node.left), name: identifier(node.right, node.right.name), ...loc(node) };
  };

  // ---------- Statements ----------
  const forTarget = (node: VariableDeclaration | AssignmentTarget): AstVariableDeclarationList | AstExpression => node.type === 'VariableDeclaration' ? variableList(node) : assignmentTarget(node);
  /** `outer` is the `export` statement around a declaration; its position is the position of the declaration. */
  const statement = (node: Statement | Directive, outer: Span | null = null): AstStatement => {
    const position = loc(outer ?? node);
    const isExport = outer !== null;
    switch (node.type) {
      case 'BlockStatement': return { ...block(node), ...position };
      case 'EmptyStatement':
      case 'DebuggerStatement':
      case 'TSNamespaceExportDeclaration': return { kind: 'EmptyStatement', ...position };
      case 'ExpressionStatement': return { kind: 'ExpressionStatement', expression: expression(node.expression), ...position };
      case 'ReturnStatement': return { kind: 'ReturnStatement', ...(node.argument ? { expression: expression(node.argument) } : {}), ...position };
      case 'ThrowStatement': return { kind: 'ThrowStatement', expression: expression(node.argument), ...position };
      case 'BreakStatement': return { kind: 'BreakStatement', ...(node.label ? { label: identifier(node.label, node.label.name) } : {}), ...position };
      case 'ContinueStatement': return { kind: 'ContinueStatement', ...(node.label ? { label: identifier(node.label, node.label.name) } : {}), ...position };
      case 'LabeledStatement': return { kind: 'LabeledStatement', label: identifier(node.label, node.label.name), statement: statement(node.body), ...position };
      case 'IfStatement': return { kind: 'IfStatement', expression: expression(node.test), thenStatement: statement(node.consequent), ...(node.alternate ? { elseStatement: statement(node.alternate) } : {}), ...position };
      case 'SwitchStatement':
        return {
          kind: 'SwitchStatement', expression: expression(node.discriminant),
          clauses: node.cases.map((item) => {
            const statements = item.consequent.map((child) => statement(child));
            return item.test ? { kind: 'CaseClause' as const, expression: expression(item.test), statements, ...loc(item) } : { kind: 'DefaultClause' as const, statements, ...loc(item) };
          }),
          ...position,
        };
      case 'WhileStatement': return { kind: 'WhileStatement', expression: expression(node.test), statement: statement(node.body), ...position };
      case 'DoWhileStatement': return { kind: 'DoStatement', statement: statement(node.body), expression: expression(node.test), ...position };
      case 'WithStatement': return { kind: 'WithStatement', expression: expression(node.object), statement: statement(node.body), ...position };
      case 'ForStatement':
        return {
          kind: 'ForStatement',
          ...(node.init ? { initializer: node.init.type === 'VariableDeclaration' ? variableList(node.init) : expression(node.init) } : {}),
          ...(node.test ? { condition: expression(node.test) } : {}), ...(node.update ? { incrementor: expression(node.update) } : {}),
          statement: statement(node.body), ...position,
        };
      case 'ForInStatement': return { kind: 'ForInStatement', initializer: forTarget(node.left), expression: expression(node.right), statement: statement(node.body), ...position };
      case 'ForOfStatement': return { kind: 'ForOfStatement', await: node.await, initializer: forTarget(node.left), expression: expression(node.right), statement: statement(node.body), ...position };
      case 'TryStatement': {
        const { handler } = node;
        const caught = handler?.param;
        return {
          kind: 'TryStatement', tryBlock: block(node.block),
          ...(handler ? { catchClause: {
            kind: 'CatchClause' as const,
            ...(caught ? { variableDeclaration: { kind: 'VariableDeclaration' as const, name: bindingName(caught), ...(caught.typeAnnotation ? { type: typeNode(caught.typeAnnotation.typeAnnotation) } : {}), ...loc(caught) } } : {}),
            block: block(handler.body), ...loc(handler),
          } } : {}),
          ...(node.finalizer ? { finallyBlock: block(node.finalizer) } : {}), ...position,
        };
      }
      case 'VariableDeclaration': return { kind: 'VariableStatement', isExport, isDeclare: node.declare === true, declarationList: variableList(node), ...position };
      case 'FunctionDeclaration':
      case 'TSDeclareFunction':
        return { kind: 'FunctionDeclaration', isExport, isDeclare: node.declare === true, ...(node.id ? { name: identifier(node.id, node.id.name) } : {}), ...callable(node), ...(node.body ? { body: block(node.body) } : {}), ...position };
      case 'ClassDeclaration': return { kind: 'ClassDeclaration', isExport, isDeclare: node.declare === true, ...classParts(node), ...position };
      case 'TSInterfaceDeclaration': {
        const { members, extras } = signatures(node.body.body);
        extras.push(...typesWithin(node.typeParameters), ...node.extends.flatMap((item) => typesWithin(item.typeArguments)));
        return { kind: 'InterfaceDeclaration', isExport, isDeclare: node.declare, name: identifier(node.id, node.id.name), heritageTypes: node.extends.map((item) => expression(item.expression)), members, extras, ...position };
      }
      case 'TSTypeAliasDeclaration':
        return { kind: 'TypeAliasDeclaration', isExport, isDeclare: node.declare, name: identifier(node.id, node.id.name), type: typeNode(node.typeAnnotation), extras: typesWithin(node.typeParameters), ...position };
      case 'TSEnumDeclaration':
        return { kind: 'EnumDeclaration', isExport, isDeclare: node.declare, name: identifier(node.id, node.id.name), extras: node.body.members.flatMap((member) => member.initializer ? [expression(member.initializer)] : []), ...position };
      case 'TSModuleDeclaration': {
        let id = node.id;
        while (id.type === 'TSQualifiedName') id = id.left as typeof id;
        return { kind: 'ModuleDeclaration', isExport, isDeclare: node.declare, name: id.type === 'Literal' ? stringLiteral(id) : identifier(id, id.name), ...(node.body ? { body: block(node.body) } : {}), ...position };
      }
      case 'TSImportEqualsDeclaration':
        return { kind: 'ImportEqualsDeclaration', isExport, isTypeOnly: node.importKind === 'type', name: identifier(node.id, node.id.name), ...(node.moduleReference.type === 'TSExternalModuleReference' ? { moduleSpecifier: stringLiteral(node.moduleReference.expression) } : { reference: qualifiedReference(node.moduleReference) }), ...position };
      case 'TSExportAssignment': return { kind: 'ExportAssignment', isExportEquals: true, expression: expression(node.expression), ...position };
      case 'ImportDeclaration': {
        // Bun runs a macro while it bundles the file, so the rules cannot check what it loads.
        if (node.source.value.startsWith('macro:') || node.attributes.some((item) => (item.key.type === 'Literal' ? item.key.value : item.key.name) === 'type' && item.value.value === 'macro')) {
          throw new SourceSyntaxError('macro imports are not supported', position.line, position.column);
        }
        let defaultName: AstIdentifier | undefined;
        let namespaceName: AstIdentifier | undefined;
        const named = node.specifiers.filter((item) => item.type === 'ImportSpecifier');
        for (const item of node.specifiers) {
          if (item.type === 'ImportDefaultSpecifier') defaultName = identifier(item, item.local.name);
          else if (item.type === 'ImportNamespaceSpecifier') namespaceName = identifier(item.local, item.local.name);
        }
        return {
          kind: 'ImportDeclaration',
          isTypeOnly: node.importKind === 'type' || (named.length > 0 && named.length === node.specifiers.length && named.every((item) => item.importKind === 'type')),
          ...(defaultName ? { defaultName } : {}), ...(namespaceName ? { namespaceName } : {}),
          ...(named.length > 0 ? { namedImports: named.map((item) => ({
            kind: 'ImportSpecifier' as const, isTypeOnly: node.importKind === 'type' || item.importKind === 'type',
            ...(item.imported.start !== item.local.start ? { propertyName: exportName(item.imported) } : {}),
            name: identifier(item.local, item.local.name), ...loc(item),
          })) } : {}),
          moduleSpecifier: stringLiteral(node.source), ...position,
        };
      }
      case 'ExportAllDeclaration':
        return { kind: 'ExportDeclaration', isTypeOnly: node.exportKind === 'type', ...(node.exported ? { namespaceExport: exportName(node.exported) } : {}), moduleSpecifier: stringLiteral(node.source), ...position };
      case 'ExportNamedDeclaration':
        if (node.declaration) return statement(node.declaration, node);
        return {
          kind: 'ExportDeclaration',
          isTypeOnly: node.exportKind === 'type' || (node.specifiers.length > 0 && node.specifiers.every((item) => item.exportKind === 'type')),
          exportClause: node.specifiers.map((item): AstExportSpecifierNode => ({
            kind: 'ExportSpecifier', isTypeOnly: node.exportKind === 'type' || item.exportKind === 'type',
            ...(item.local.start !== item.exported.start ? { propertyName: exportName(item.local) } : {}),
            name: exportName(item.exported), ...loc(item),
          })),
          ...(node.source ? { moduleSpecifier: stringLiteral(node.source) } : {}), ...position,
        };
      case 'ExportDefaultDeclaration': {
        const { declaration } = node;
        switch (declaration.type) {
          case 'FunctionDeclaration':
          case 'TSDeclareFunction':
          case 'ClassDeclaration':
          case 'TSInterfaceDeclaration': return statement(declaration as Statement, node);
          default: return { kind: 'ExportAssignment', isExportEquals: false, expression: expression(declaration as Expression), ...position };
        }
      }
      default: throw new Error(`unexpected statement ${(node as OxcNode).type} in ${fileName}:${position.line}`);
    }
  };

  const source: AstSourceFile = { kind: 'SourceFile', fileName, text, statements: parsed.program.body.map((child) => statement(child)), start: 0, end: text.length, line: 1, column: 1 };
  linkParents(source, undefined);
  return source;
}
