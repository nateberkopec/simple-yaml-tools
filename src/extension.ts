import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as vscode from 'vscode';
import Ajv, { ErrorObject, ValidateFunction } from 'ajv';
import addFormats from 'ajv-formats';
import { minimatch } from 'minimatch';
import {
  isMap,
  isScalar,
  isSeq,
  LineCounter,
  parseDocument,
  Scalar,
  YAMLMap,
  YAMLSeq,
  type Document,
  type Node as YAMLNode,
  type Pair
} from 'yaml';

type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };
type PathSegment = string | number;
type SchemaAssociations = Record<string, string | string[]>;

const SOURCE = 'Simple YAML';

let diagnostics: vscode.DiagnosticCollection;
const schemaCache = new Map<string, Promise<unknown>>();
const validatorCache = new Map<string, Promise<{ schema: unknown; validate?: ValidateFunction; error?: string }>>();

export function activate(context: vscode.ExtensionContext) {
  diagnostics = vscode.languages.createDiagnosticCollection('simple-yaml');
  context.subscriptions.push(diagnostics);

  const validateOpenYamlDocuments = () => {
    for (const document of vscode.workspace.textDocuments) {
      if (document.languageId === 'yaml') {
        void validateDocument(document);
      }
    }
  };
  const refreshSchemas = () => {
    schemaCache.clear();
    validatorCache.clear();
    validateOpenYamlDocuments();
  };
  const schemaWatcher = vscode.workspace.createFileSystemWatcher('**/*.{json,yaml,yml}');

  context.subscriptions.push(
    vscode.workspace.onDidOpenTextDocument(document => {
      if (document.languageId === 'yaml') {
        void validateDocument(document);
      }
    }),
    vscode.workspace.onDidChangeTextDocument(event => {
      if (event.document.languageId === 'yaml') {
        void validateDocument(event.document);
      }
    }),
    vscode.workspace.onDidSaveTextDocument(document => {
      if (document.languageId === 'yaml') {
        void validateDocument(document);
      }
    }),
    vscode.workspace.onDidChangeConfiguration(event => {
      if (event.affectsConfiguration('simpleYaml') || event.affectsConfiguration('yaml.schemas')) {
        refreshSchemas();
      }
    }),
    schemaWatcher,
    schemaWatcher.onDidChange(refreshSchemas),
    schemaWatcher.onDidCreate(refreshSchemas),
    schemaWatcher.onDidDelete(refreshSchemas),
    vscode.languages.registerHoverProvider('yaml', {
      provideHover: provideSchemaHover
    }),
    vscode.commands.registerCommand('simpleYaml.sortKeys', () => sortActiveYamlDocument({ keys: true, sequences: false })),
    vscode.commands.registerCommand('simpleYaml.sortSequences', () => sortActiveYamlDocument({ keys: false, sequences: true })),
    vscode.commands.registerCommand('simpleYaml.sortKeysAndSequences', () => sortActiveYamlDocument({ keys: true, sequences: true }))
  );

  validateOpenYamlDocuments();
}

export function deactivate() {
  diagnostics?.dispose();
}

async function validateDocument(document: vscode.TextDocument): Promise<void> {
  if (!vscode.workspace.getConfiguration('simpleYaml', document.uri).get<boolean>('validate', true)) {
    diagnostics.delete(document.uri);
    return;
  }

  const maxProblems = vscode.workspace.getConfiguration('simpleYaml', document.uri).get<number>('maxNumberOfProblems', 200);
  const found: vscode.Diagnostic[] = [];
  const parsed = parseYaml(document);

  for (const error of [...parsed.doc.errors, ...parsed.doc.warnings]) {
    found.push(diagnosticFromYamlError(document, error));
  }

  if (parsed.doc.contents) {
    collectInvalidKeyDiagnostics(document, parsed.doc.contents, found);
  }

  if (parsed.doc.errors.length === 0 && parsed.doc.contents) {
    const schemaIds = getMatchingSchemaIds(document);
    for (const schemaId of schemaIds) {
      const compiled = await getValidator(schemaId, document.uri);
      if (compiled.error) {
        found.push(new vscode.Diagnostic(fullDocumentRange(document), `Schema could not be loaded: ${compiled.error}`, vscode.DiagnosticSeverity.Error));
        continue;
      }
      if (!compiled.validate) {
        continue;
      }

      const value = yamlNodeToJson(parsed.doc.contents);
      const valid = compiled.validate(value);
      if (!valid) {
        for (const error of compiled.validate.errors ?? []) {
          found.push(diagnosticFromAjvError(document, parsed.doc.contents, error));
        }
      }
    }
  }

  diagnostics.set(document.uri, found.slice(0, maxProblems));
}

function parseYaml(document: vscode.TextDocument): { doc: Document; lineCounter: LineCounter } {
  const lineCounter = new LineCounter();
  const doc = parseDocument(document.getText(), {
    lineCounter,
    prettyErrors: false,
    uniqueKeys: false
  });
  return { doc, lineCounter };
}

function diagnosticFromYamlError(document: vscode.TextDocument, error: unknown): vscode.Diagnostic {
  const typed = error as { message?: string; pos?: [number, number]; name?: string };
  const start = typeof typed.pos?.[0] === 'number' ? typed.pos[0] : 0;
  const end = typeof typed.pos?.[1] === 'number' ? Math.max(typed.pos[1], start + 1) : start + 1;
  const diagnostic = new vscode.Diagnostic(rangeFromOffsets(document, start, end), typed.message ?? String(error), vscode.DiagnosticSeverity.Error);
  diagnostic.source = SOURCE;
  diagnostic.code = typed.name;
  return diagnostic;
}

function collectInvalidKeyDiagnostics(document: vscode.TextDocument, node: YAMLNode, found: vscode.Diagnostic[]): void {
  if (isMap(node)) {
    for (const pair of node.items as Pair[]) {
      const key = pair.key as YAMLNode | null;
      if (!key || !isScalar(key) || typeof key.value !== 'string') {
        found.push(diagnosticForNode(document, key ?? node, 'Node has an invalid key node type. YAML object keys must be scalar strings for schema validation.'));
      }
      const value = pair.value as YAMLNode | null;
      if (value) {
        collectInvalidKeyDiagnostics(document, value, found);
      }
    }
  } else if (isSeq(node)) {
    for (const item of node.items) {
      if (item) {
        collectInvalidKeyDiagnostics(document, item as YAMLNode, found);
      }
    }
  }
}

function diagnosticFromAjvError(document: vscode.TextDocument, root: YAMLNode, error: ErrorObject): vscode.Diagnostic {
  let pathSegments = pointerToPath(error.instancePath);
  let message = error.message ?? 'Schema validation failed';

  if (error.keyword === 'required' && typeof error.params.missingProperty === 'string') {
    message = `Node is not found: missing required property "${error.params.missingProperty}".`;
  } else if (error.keyword === 'additionalProperties' && typeof error.params.additionalProperty === 'string') {
    message = `Node is not a valid child node: "${error.params.additionalProperty}" is not allowed here.`;
    pathSegments = [...pathSegments, error.params.additionalProperty];
  } else if (error.keyword === 'type') {
    message = `Node has an invalid type: expected ${String(error.params.type)}.`;
  } else if (error.keyword === 'enum') {
    message = 'Node has an invalid value: expected one of the schema enum values.';
  }

  const node = findNodeAtPath(root, pathSegments) ?? findNodeAtPath(root, pathSegments.slice(0, -1)) ?? root;
  const diagnostic = diagnosticForNode(document, node, message);
  diagnostic.source = SOURCE;
  diagnostic.code = error.keyword;
  return diagnostic;
}

function diagnosticForNode(document: vscode.TextDocument, node: YAMLNode, message: string): vscode.Diagnostic {
  const diagnostic = new vscode.Diagnostic(rangeForNode(document, node), message, vscode.DiagnosticSeverity.Error);
  diagnostic.source = SOURCE;
  return diagnostic;
}

function getMatchingSchemaIds(document: vscode.TextDocument): string[] {
  const associations = getSchemaAssociations(document.uri);
  const workspaceFolder = vscode.workspace.getWorkspaceFolder(document.uri);
  const absolutePath = document.uri.fsPath;
  const relativePath = workspaceFolder ? path.relative(workspaceFolder.uri.fsPath, absolutePath).replaceAll(path.sep, '/') : path.basename(absolutePath);
  const ids: string[] = [];

  for (const [schemaId, globs] of Object.entries(associations)) {
    const patterns = Array.isArray(globs) ? globs : [globs];
    if (patterns.some(pattern => matchesPattern(relativePath, absolutePath, pattern))) {
      ids.push(schemaId);
    }
  }

  return ids;
}

function getSchemaAssociations(uri: vscode.Uri): SchemaAssociations {
  const simpleSchemas = vscode.workspace.getConfiguration('simpleYaml', uri).get<SchemaAssociations>('schemas', {});
  const yamlSchemas = vscode.workspace.getConfiguration('yaml', uri).get<SchemaAssociations>('schemas', {});
  return { ...yamlSchemas, ...simpleSchemas };
}

function matchesPattern(relativePath: string, absolutePath: string, pattern: string): boolean {
  if (pattern.startsWith('/')) {
    return minimatch(absolutePath, pattern, { dot: true });
  }
  return minimatch(relativePath, pattern, { dot: true, matchBase: true }) || minimatch(absolutePath, pattern, { dot: true });
}

async function getValidator(schemaId: string, documentUri: vscode.Uri): Promise<{ schema: unknown; validate?: ValidateFunction; error?: string }> {
  const workspaceFolder = vscode.workspace.getWorkspaceFolder(documentUri);
  const cacheKey = `${workspaceFolder?.uri.toString() ?? ''}|${schemaId}`;
  const cached = validatorCache.get(cacheKey);
  if (cached) {
    return cached;
  }

  const promise = (async () => {
    try {
      const schema = await loadSchema(schemaId, documentUri);
      const ajv = new Ajv({ allErrors: true, strict: false, allowUnionTypes: true });
      addFormats(ajv);
      const validate = ajv.compile(schema as object);
      return { schema, validate };
    } catch (error) {
      return { schema: undefined, error: error instanceof Error ? error.message : String(error) };
    }
  })();

  validatorCache.set(cacheKey, promise);
  return promise;
}

async function loadSchema(schemaId: string, documentUri: vscode.Uri): Promise<unknown> {
  const workspaceFolder = vscode.workspace.getWorkspaceFolder(documentUri);
  const basePath = workspaceFolder?.uri.fsPath ?? path.dirname(documentUri.fsPath);
  const resolved = resolveSchemaId(schemaId, basePath);
  const cached = schemaCache.get(resolved);
  if (cached) {
    return cached;
  }

  const promise = (async () => {
    let text: string;
    if (/^https?:\/\//i.test(resolved)) {
      const response = await fetch(resolved);
      if (!response.ok) {
        throw new Error(`${response.status} ${response.statusText}`);
      }
      text = await response.text();
    } else {
      text = await fs.readFile(resolved, 'utf8');
    }

    try {
      return JSON.parse(text) as unknown;
    } catch {
      return parseDocument(text).toJSON();
    }
  })();

  schemaCache.set(resolved, promise);
  return promise;
}

function resolveSchemaId(schemaId: string, basePath: string): string {
  if (/^https?:\/\//i.test(schemaId)) {
    return schemaId;
  }
  if (schemaId.startsWith('file://')) {
    return vscode.Uri.parse(schemaId).fsPath;
  }
  if (path.isAbsolute(schemaId)) {
    return schemaId;
  }
  return path.resolve(basePath, schemaId);
}

async function provideSchemaHover(document: vscode.TextDocument, position: vscode.Position): Promise<vscode.Hover | undefined> {
  const parsed = parseYaml(document);
  if (!parsed.doc.contents || parsed.doc.errors.length > 0) {
    return undefined;
  }

  const located = findPathAtOffset(parsed.doc.contents, document.offsetAt(position), []);
  if (!located) {
    return undefined;
  }

  for (const schemaId of getMatchingSchemaIds(document)) {
    const compiled = await getValidator(schemaId, document.uri);
    if (compiled.error || !compiled.schema) {
      continue;
    }

    const schema = schemaAtPath(compiled.schema, located.path);
    const description = schemaDescription(schema);
    if (description) {
      const markdown = new vscode.MarkdownString(undefined, true);
      markdown.supportHtml = false;
      const title = typeof schema?.title === 'string' ? `**${schema.title}**\n\n` : '';
      markdown.appendMarkdown(`${title}${description}`);
      return new vscode.Hover(markdown, rangeForNode(document, located.node));
    }
  }

  return undefined;
}

function schemaDescription(schema: AnySchema | undefined): string | undefined {
  if (!schema) {
    return undefined;
  }
  if (typeof schema.markdownDescription === 'string') {
    return schema.markdownDescription;
  }
  if (typeof schema.description === 'string') {
    return schema.description;
  }
  return undefined;
}

type AnySchema = Record<string, unknown>;

function schemaAtPath(rootSchema: unknown, pathSegments: PathSegment[]): AnySchema | undefined {
  let current = dereference(rootSchema as AnySchema, rootSchema);

  for (const segment of pathSegments) {
    current = mergeAllOf(current, rootSchema);
    current = dereference(current, rootSchema);
    if (!current) {
      return undefined;
    }

    if (typeof segment === 'number') {
      const items = current.items;
      if (Array.isArray(items)) {
        current = items[segment] as AnySchema | undefined;
      } else {
        current = items as AnySchema | undefined;
      }
    } else {
      const properties = current.properties as Record<string, AnySchema> | undefined;
      if (properties?.[segment]) {
        current = properties[segment];
      } else {
        const patternProperties = current.patternProperties as Record<string, AnySchema> | undefined;
        const pattern = patternProperties && Object.keys(patternProperties).find(key => new RegExp(key).test(segment));
        if (pattern) {
          current = patternProperties[pattern];
        } else if (typeof current.additionalProperties === 'object' && current.additionalProperties !== null) {
          current = current.additionalProperties as AnySchema;
        } else {
          return undefined;
        }
      }
    }
  }

  return dereference(mergeAllOf(current, rootSchema), rootSchema);
}

function mergeAllOf(schema: AnySchema | undefined, rootSchema: unknown): AnySchema | undefined {
  if (!schema || !Array.isArray(schema.allOf)) {
    return schema;
  }

  const merged: AnySchema = { ...schema };
  delete merged.allOf;
  for (const part of schema.allOf) {
    const resolved = dereference(part as AnySchema, rootSchema);
    if (resolved) {
      Object.assign(merged, resolved, merged);
      if (typeof resolved.properties === 'object' && typeof merged.properties === 'object') {
        merged.properties = { ...(resolved.properties as object), ...(merged.properties as object) };
      }
    }
  }
  return merged;
}

function dereference(schema: AnySchema | undefined, rootSchema: unknown): AnySchema | undefined {
  if (!schema || typeof schema.$ref !== 'string') {
    return schema;
  }
  const ref = schema.$ref;
  if (!ref.startsWith('#/')) {
    return schema;
  }

  let current: unknown = rootSchema;
  for (const rawPart of ref.slice(2).split('/')) {
    const part = rawPart.replaceAll('~1', '/').replaceAll('~0', '~');
    if (!current || typeof current !== 'object') {
      return undefined;
    }
    current = (current as Record<string, unknown>)[part];
  }

  if (!current || typeof current !== 'object') {
    return undefined;
  }
  return { ...(current as AnySchema), ...schema, $ref: undefined };
}

async function sortActiveYamlDocument(options: { keys: boolean; sequences: boolean }): Promise<void> {
  const editor = vscode.window.activeTextEditor;
  if (!editor || editor.document.languageId !== 'yaml') {
    await vscode.window.showWarningMessage('Open a YAML document before running this command.');
    return;
  }

  const document = editor.document;
  const parsed = parseYaml(document);
  if (parsed.doc.errors.length > 0) {
    await vscode.window.showErrorMessage('Fix YAML syntax errors before sorting.');
    return;
  }
  if (!parsed.doc.contents) {
    return;
  }

  sortNode(parsed.doc.contents, options);
  const nextText = parsed.doc.toString({ lineWidth: 0 });
  const fullRange = fullDocumentRange(document);
  await editor.edit(builder => builder.replace(fullRange, nextText));
}

function sortNode(node: YAMLNode, options: { keys: boolean; sequences: boolean }): void {
  if (isMap(node)) {
    for (const pair of node.items as Pair[]) {
      if (pair.value) {
        sortNode(pair.value as YAMLNode, options);
      }
    }
    if (options.keys) {
      node.items.sort((left, right) => keyText(left).localeCompare(keyText(right), undefined, { numeric: true, sensitivity: 'base' }));
    }
  } else if (isSeq(node)) {
    for (const item of node.items) {
      if (item) {
        sortNode(item as YAMLNode, options);
      }
    }
    if (options.sequences) {
      node.items.sort((left, right) => nodeSortText(left as YAMLNode | null).localeCompare(nodeSortText(right as YAMLNode | null), undefined, { numeric: true, sensitivity: 'base' }));
    }
  }
}

function keyText(pair: Pair): string {
  return scalarKeyToString(pair.key as YAMLNode | null) ?? '';
}

function nodeSortText(node: YAMLNode | null): string {
  if (!node) {
    return '';
  }
  if (isScalar(node)) {
    return String(node.value ?? '');
  }
  return node.toString();
}

function yamlNodeToJson(node: YAMLNode | null): JsonValue {
  if (!node) {
    return null;
  }
  if (isScalar(node)) {
    const value = node.value;
    if (value === undefined) {
      return null;
    }
    if (value instanceof Date) {
      return value.toISOString();
    }
    if (typeof value === 'bigint') {
      return value.toString();
    }
    if (['string', 'number', 'boolean'].includes(typeof value) || value === null) {
      return value as JsonValue;
    }
    return String(value);
  }
  if (isSeq(node)) {
    return node.items.map(item => yamlNodeToJson(item as YAMLNode | null));
  }
  if (isMap(node)) {
    const output: Record<string, JsonValue> = {};
    for (const pair of node.items as Pair[]) {
      const key = scalarKeyToString(pair.key as YAMLNode | null);
      if (key !== undefined) {
        output[key] = yamlNodeToJson(pair.value as YAMLNode | null);
      }
    }
    return output;
  }
  return null;
}

function findPathAtOffset(node: YAMLNode, offset: number, pathSegments: PathSegment[]): { path: PathSegment[]; node: YAMLNode } | undefined {
  if (!nodeContainsOffset(node, offset)) {
    return undefined;
  }

  if (isMap(node)) {
    for (const pair of node.items as Pair[]) {
      const key = pair.key as YAMLNode | null;
      const value = pair.value as YAMLNode | null;
      const keyTextValue = scalarKeyToString(key);
      if (keyTextValue === undefined) {
        continue;
      }
      const childPath = [...pathSegments, keyTextValue];
      if (key && nodeContainsOffset(key, offset)) {
        return { path: childPath, node: key };
      }
      if (value && nodeContainsOffset(value, offset)) {
        return findPathAtOffset(value, offset, childPath) ?? { path: childPath, node: value };
      }
    }
  } else if (isSeq(node)) {
    for (let index = 0; index < node.items.length; index += 1) {
      const item = node.items[index] as YAMLNode | null;
      if (item && nodeContainsOffset(item, offset)) {
        return findPathAtOffset(item, offset, [...pathSegments, index]) ?? { path: [...pathSegments, index], node: item };
      }
    }
  }

  return { path: pathSegments, node };
}

function findNodeAtPath(node: YAMLNode, pathSegments: PathSegment[]): YAMLNode | undefined {
  if (pathSegments.length === 0) {
    return node;
  }
  const [head, ...tail] = pathSegments;
  if (isMap(node) && typeof head === 'string') {
    for (const pair of node.items as Pair[]) {
      if (scalarKeyToString(pair.key as YAMLNode | null) === head) {
        if (tail.length === 0) {
          return (pair.value as YAMLNode | null) ?? (pair.key as YAMLNode | undefined);
        }
        return pair.value ? findNodeAtPath(pair.value as YAMLNode, tail) : undefined;
      }
    }
  }
  if (isSeq(node) && typeof head === 'number') {
    const item = node.items[head] as YAMLNode | null;
    return item ? findNodeAtPath(item, tail) : undefined;
  }
  return undefined;
}

function scalarKeyToString(node: YAMLNode | null): string | undefined {
  if (!node || !isScalar(node)) {
    return undefined;
  }
  const value = (node as Scalar).value;
  return typeof value === 'string' ? value : undefined;
}

function nodeContainsOffset(node: YAMLNode, offset: number): boolean {
  const range = node.range;
  if (!range) {
    return false;
  }
  return offset >= range[0] && offset <= range[2];
}

function rangeForNode(document: vscode.TextDocument, node: YAMLNode): vscode.Range {
  const range = node.range;
  if (!range) {
    return fullDocumentRange(document);
  }
  return rangeFromOffsets(document, range[0], Math.max(range[1], range[0] + 1));
}

function rangeFromOffsets(document: vscode.TextDocument, start: number, end: number): vscode.Range {
  const safeStart = Math.max(0, Math.min(start, document.getText().length));
  const safeEnd = Math.max(safeStart, Math.min(end, document.getText().length));
  return new vscode.Range(document.positionAt(safeStart), document.positionAt(safeEnd));
}

function fullDocumentRange(document: vscode.TextDocument): vscode.Range {
  const lastLine = Math.max(document.lineCount - 1, 0);
  return new vscode.Range(new vscode.Position(0, 0), document.lineAt(lastLine).range.end);
}

function pointerToPath(pointer: string): PathSegment[] {
  if (!pointer) {
    return [];
  }
  return pointer
    .slice(1)
    .split('/')
    .map(segment => segment.replaceAll('~1', '/').replaceAll('~0', '~'))
    .map(segment => (/^(0|[1-9]\d*)$/.test(segment) ? Number(segment) : segment));
}
