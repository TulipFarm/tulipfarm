import { globSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseSync } from 'oxc-parser';

const functions = new Set(['FunctionDeclaration', 'FunctionExpression', 'ArrowFunctionExpression']);
const nonfailureStatuses = new Set(['blocked', 'ready', 'completed', 'waiting']);
const message =
  'Do not return raw tool errors. Use repairableToolFailure, toolFailure, or a narrowed domain error contract with safe repair guidance.';

function unwrap(node) {
  while (
    node &&
    [
      'ParenthesizedExpression',
      'TSAsExpression',
      'TSSatisfiesExpression',
      'TSNonNullExpression',
      'TSTypeAssertion',
    ].includes(node.type)
  )
    node = node.expression;
  return node;
}

function children(node) {
  return Object.values(node).flatMap(value =>
    Array.isArray(value) ? value.filter(item => item?.type) : value?.type ? [value] : [],
  );
}

function name(node) {
  node = unwrap(node);
  return node?.name ?? node?.value;
}

function member(node, property) {
  return node?.type === 'MemberExpression' && name(node.property) === property;
}

function resultContract(node) {
  if (node?.type !== 'TSTypeReference') return false;
  if (name(node.typeName) === 'Promise') return resultContract(node.typeArguments?.params[0]);
  return /(?:Result|Output|Failure)$/.test(name(node.typeName) ?? '');
}

function statusExpression(node) {
  if (node.type === 'ConditionalExpression')
    return statusExpression(node.consequent) && statusExpression(node.alternate);
  return (
    node.type === 'Literal' && (nonfailureStatuses.has(node.value) || node.value === 'failed' || node.value === 'stale')
  );
}

function domainGuard(node, error) {
  if (!node) return false;
  if (node.type === 'ParenthesizedExpression') return domainGuard(node.expression, error);
  if (
    node.type === 'BinaryExpression' &&
    node.operator === 'instanceof' &&
    name(node.left) === error &&
    node.right.type === 'Identifier' &&
    node.right.name !== 'Error'
  )
    return true;
  if (node.type === 'LogicalExpression' && node.operator === '&&')
    return domainGuard(node.left, error) || domainGuard(node.right, error);
  if (node.type === 'LogicalExpression' && node.operator === '||')
    return domainGuard(node.left, error) && domainGuard(node.right, error);
  if (
    node.type === 'CallExpression' &&
    ['has', 'includes', 'test'].some(method => member(node.callee, method)) &&
    node.arguments.some(argument => member(argument, 'message') && name(argument.object) === error)
  )
    return true;
  return false;
}

export function toolErrorBoundaryProblems(path: string, source: string) {
  const parsed = parseSync(path, source);
  if (parsed.errors.length) return parsed.errors.map(error => `${path}: tool-error-boundary: ${error.message}`);
  const parents = new Map();
  const bindings = new Map();
  const scopes = new Map();
  const errors = new Set();
  const returns = [];
  const problems = new Set<string>();
  const report = node => {
    const line = source.slice(0, node.start).split('\n').length;
    problems.add(`${path}:${line}: tool-error-boundary: ${message}`);
  };
  const bindingKey = (identifier, scope) => identifier + ':' + scope?.start;
  function bind(identifier, value, scope) {
    const key = bindingKey(identifier, scope);
    bindings.set(key, [...(bindings.get(key) ?? []), value]);
  }
  function collect(node, scope) {
    if (functions.has(node.type)) scope = node;
    scopes.set(node, scope);
    if (node.type === 'CatchClause' && node.param?.type === 'Identifier') errors.add(node.param);
    if (functions.has(node.type))
      for (const parameter of node.params) {
        const type = parameter.typeAnnotation?.typeAnnotation;
        if (
          parameter.type === 'Identifier' &&
          ((/^(?:error|err|cause|failure)$/.test(parameter.name) && type?.type === 'TSUnknownKeyword') ||
            (type?.type === 'TSTypeReference' && name(type.typeName) === 'Error') ||
            (parents.get(node)?.type === 'CallExpression' &&
              member(parents.get(node).callee, 'catch') &&
              parameter === node.params[0]))
        )
          errors.add(parameter);
      }
    const target =
      node.type === 'VariableDeclarator' ? node.id : node.type === 'AssignmentExpression' ? node.left : null;
    const value = node.type === 'VariableDeclarator' ? node.init : node.right;
    if (target?.type === 'Identifier' && value) {
      bind(target.name, value, scope);
    }
    if (target?.type === 'ObjectPattern' && value) {
      for (const property of target.properties) {
        if (property.type !== 'Property' || name(property.key) !== 'message' || property.value.type !== 'Identifier')
          continue;
        const diagnostic = {
          type: 'MemberExpression',
          object: value,
          property: property.key,
          start: property.start,
          end: property.end,
        };
        parents.set(diagnostic, node);
        scopes.set(diagnostic, scope);
        bind(property.value.name, diagnostic, scope);
      }
    }
    if (node.type === 'ReturnStatement' && node.argument) returns.push([node.argument, scope]);
    if (node.type === 'ArrowFunctionExpression' && node.body.type !== 'BlockStatement')
      returns.push([node.body, scope]);
    if (node.type === 'Literal' && node.value === 'storage-fault') report(node);
    for (const child of children(node)) {
      parents.set(child, node);
      collect(child, scope);
    }
  }
  collect(parsed.program, undefined);

  function errorBinding(identifier, node, scope, seen = new Set()) {
    if (seen.has(identifier)) return false;
    seen.add(identifier);
    if (
      [...errors].some(error => {
        if (error.name !== identifier) return false;
        let owner = parents.get(error);
        if (owner?.type === 'CatchClause') return node.start >= owner.body.start && node.end <= owner.body.end;
        while (owner && !functions.has(owner.type)) owner = parents.get(owner);
        return owner === scope;
      })
    )
      return true;
    return (bindings.get(bindingKey(identifier, scope)) ?? []).some(
      value => value.type === 'Identifier' && errorBinding(value.name, value, scope, seen),
    );
  }

  function narrowed(node, error) {
    let child = node;
    for (let parent = parents.get(child); parent; child = parent, parent = parents.get(parent)) {
      if (
        (parent.type === 'IfStatement' || parent.type === 'ConditionalExpression') &&
        child === parent.consequent &&
        domainGuard(parent.test, error)
      )
        return true;
      if (parent.type === 'LogicalExpression' && parent.operator === '&&' && child === parent.right)
        if (domainGuard(parent.left, error)) return true;
      if (parent.type === 'BlockStatement') {
        for (const statement of parent.body) {
          if (statement.start >= child.start) break;
          if (
            statement.type === 'IfStatement' &&
            statement.test.type === 'UnaryExpression' &&
            statement.test.operator === '!' &&
            domainGuard(statement.test.argument, error) &&
            (statement.consequent.type === 'ThrowStatement' ||
              (statement.consequent.type === 'BlockStatement' &&
                statement.consequent.body.at(-1)?.type === 'ThrowStatement'))
          )
            return true;
        }
      }
      if (functions.has(parent.type)) break;
    }
    return false;
  }

  function caught(node) {
    for (let parent = parents.get(node); parent; parent = parents.get(parent)) {
      if (parent.type === 'CatchClause' && parent.param?.type === 'Identifier') return parent.param.name;
      if (functions.has(parent.type))
        return member(parents.get(parent)?.callee, 'catch') ? parent.params[0]?.name : undefined;
    }
    return undefined;
  }

  for (const [result, scope] of returns) {
    const seen = new Set();
    function inspect(node, inCall = false, bare = node === result) {
      if (seen.has(node) || functions.has(node.type)) return;
      seen.add(node);
      if (node.type === 'Property') {
        inspect(node.value, inCall);
        return;
      }
      if (node.type === 'NewExpression' || (node.type === 'BinaryExpression' && node.operator !== '+')) return;
      if (
        node.type === 'CallExpression' &&
        ['parse', 'safeParse', 'exec', 'test', 'has', 'includes'].some(method => member(node.callee, method))
      )
        return;
      if (node.type === 'ConditionalExpression') {
        if (bare && statusExpression(node)) return;
        inspect(node.consequent, inCall, bare);
        inspect(node.alternate, inCall, bare);
        return;
      }
      if (node.type === 'Identifier') {
        const parent = parents.get(node);
        if (
          (parent?.type === 'TemplateLiteral' || (parent?.type === 'BinaryExpression' && parent.operator === '+')) &&
          errorBinding(node.name, node, scopes.get(node))
        )
          report(node);
        const values = bindings.get(bindingKey(node.name, scopes.get(node)));
        if (values) for (const value of values) inspect(value, inCall, bare);
        else if (node === result && caught(node) && errorBinding(node.name, node, scope)) report(node);
        return;
      }
      const error = caught(node);
      if (
        error &&
        !inCall &&
        !resultContract(scope?.returnType?.typeAnnotation) &&
        node.type === 'ObjectExpression' &&
        node.properties.some(
          property =>
            name(property.key) === 'error' &&
            property.value.type === 'Literal' &&
            typeof property.value.value === 'string',
        ) &&
        !node.properties.some(
          property =>
            property.type === 'SpreadElement' || ['category', 'instruction', 'repairable'].includes(name(property.key)),
        ) &&
        !narrowed(node, error)
      )
        report(node);
      if (
        error &&
        (node.type === 'Literal' || node.type === 'TemplateLiteral') &&
        (typeof node.value === 'string' || node.type === 'TemplateLiteral') &&
        bare &&
        !nonfailureStatuses.has(node.value) &&
        !narrowed(node, error)
      )
        report(node);
      if (
        member(node, 'message') &&
        unwrap(node.object).type === 'Identifier' &&
        errorBinding(name(node.object), node, scopes.get(node)) &&
        !narrowed(node, name(node.object))
      )
        report(node);
      if (node.type === 'MemberExpression') return;
      if (
        node.type === 'CallExpression' &&
        (((name(node.callee) === 'String' ||
          (member(node.callee, 'stringify') && name(node.callee.object) === 'JSON')) &&
          unwrap(node.arguments[0])?.type === 'Identifier' &&
          errorBinding(name(node.arguments[0]), node, scopes.get(node))) ||
          (member(node.callee, 'toString') &&
            unwrap(node.callee.object).type === 'Identifier' &&
            errorBinding(name(node.callee.object), node, scopes.get(node))))
      )
        report(node);
      for (const child of children(node)) inspect(child, inCall || node.type === 'CallExpression');
    }
    inspect(result);
  }
  return [...problems];
}

export function checkToolErrorBoundaries(root = process.cwd()) {
  return globSync(['packages/{agents,conversations}/src/**/*.{ts,tsx,mts,cts}'], {
    cwd: root,
    exclude: ['**/node_modules/**', '**/dist/**'],
  })
    .sort()
    .flatMap(path => toolErrorBoundaryProblems(path, readFileSync(join(root, path), 'utf8')));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const problems = checkToolErrorBoundaries();
  if (problems.length) {
    console.error(problems.join('\n'));
    process.exitCode = 1;
  } else console.log('Tool execution boundaries do not return raw error diagnostics.');
}
