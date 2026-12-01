import { createRequire } from 'node:module';
import { dirname as pathDirname, join } from 'node:path';
import TreeSitter from '@vscode/tree-sitter-wasm';
import type { Node, Tree } from '@vscode/tree-sitter-wasm';
import type { AnalysisCapability, AnalysisResolutionStatus, ScanFile } from '@repolens/shared';
import type {
  LanguageAdapter,
  LanguageAdapterDiagnostic,
  LanguageAdapterSourceContext,
  LanguageDependencyContext,
  LanguageDependencyResolution,
  LanguageExportDraft,
  LanguageImportDraft,
  LanguageRelationshipDraft,
  LanguageSymbolDraft,
} from '@repolens/core';

const TREE_SITTER_WASM_PACKAGE_VERSION = '0.3.1';
const require = createRequire(import.meta.url);
const TREE_SITTER_RUNTIME_PATH = require.resolve('@vscode/tree-sitter-wasm');
const TREE_SITTER_WASM_DIRECTORY = pathDirname(TREE_SITTER_RUNTIME_PATH);
const MAX_SYNTAX_DIAGNOSTICS = 50;
const MAX_EXTRACTED_SYMBOLS = 25_000;
const MAX_EXTRACTED_IMPORTS = 25_000;

let runtimeReady: Promise<void> | null = null;
const loadedLanguages = new Map<string, Promise<TreeSitter.Language>>();

type TreeSitterLanguageId = 'python' | 'java' | 'go' | 'rust';

interface TreeSitterDocument {
  readonly languageId: TreeSitterLanguageId;
  readonly sourceText: string;
  readonly tree: Tree;
}

interface SymbolRecord {
  readonly node: Node;
  readonly draft: LanguageSymbolDraft;
}

const LANGUAGE_LABELS: Readonly<Record<TreeSitterLanguageId, string>> = {
  python: 'Python',
  java: 'Java',
  go: 'Go',
  rust: 'Rust',
};
const EXTENSIONS: Readonly<Record<TreeSitterLanguageId, readonly string[]>> = {
  python: ['.py', '.pyi'],
  java: ['.java'],
  go: ['.go'],
  rust: ['.rs'],
};
const GRAMMAR_NAMES: Readonly<Record<TreeSitterLanguageId, string>> = {
  python: 'python',
  java: 'java',
  go: 'go',
  rust: 'rust',
};

export class TreeSitterLanguageAdapter implements LanguageAdapter {
  readonly id: TreeSitterLanguageId;
  readonly displayName: string;
  readonly displayNames: readonly string[];
  readonly supportedExtensions: readonly string[];
  readonly parserName: string;
  readonly parserVersion = TREE_SITTER_WASM_PACKAGE_VERSION;

  constructor(languageId: TreeSitterLanguageId) {
    this.id = languageId;
    this.displayName = LANGUAGE_LABELS[languageId];
    this.displayNames = [this.displayName];
    this.supportedExtensions = EXTENSIONS[languageId];
    this.parserName = `tree-sitter-${GRAMMAR_NAMES[languageId]}`;
  }

  detect(file: ScanFile): boolean {
    return (
      file.language === this.displayName &&
      this.supportedExtensions.some((extension) => extension === file.extension.toLowerCase())
    );
  }

  async parse(context: LanguageAdapterSourceContext): Promise<TreeSitterDocument> {
    if (context.signal?.aborted) {
      throw new Error('Analysis cancelled before syntax parsing began.');
    }
    await initializeTreeSitter();
    const language = await loadLanguage(this.id);
    const parser = new TreeSitter.Parser();
    try {
      parser.setLanguage(language);
      const tree = parser.parse(context.sourceText, null, {
        progressCallback: () => context.signal?.aborted ?? false,
      });
      if (tree === null) {
        throw new Error('Tree-sitter cancelled parsing before returning a syntax tree.');
      }
      if (context.signal?.aborted) {
        tree.delete();
        throw new Error('Analysis cancelled during syntax parsing.');
      }
      return { languageId: this.id, sourceText: context.sourceText, tree };
    } finally {
      parser.delete();
    }
  }

  extractSymbols(
    parseTree: unknown,
    context: LanguageAdapterSourceContext,
  ): readonly LanguageSymbolDraft[] {
    const document = requireDocument(parseTree, this.id);
    return collectSymbols(document, context.filePath).map((record) => record.draft);
  }

  extractImports(
    parseTree: unknown,
    context: LanguageAdapterSourceContext,
  ): readonly LanguageImportDraft[] {
    const document = requireDocument(parseTree, this.id);
    return collectImports(document, context.filePath).map((item) => item.draft);
  }

  extractExports(
    parseTree: unknown,
    context: LanguageAdapterSourceContext,
  ): readonly LanguageExportDraft[] {
    const document = requireDocument(parseTree, this.id);
    const symbols = collectSymbols(document, context.filePath);
    if (this.id !== 'go' && this.id !== 'rust') return [];
    return symbols
      .filter((record) => record.draft.exported)
      .map((record, index) => ({
        key: `export:${index}:${record.draft.key}`,
        name: record.draft.name,
        localSymbolKey: record.draft.key,
        location: record.draft.location,
        metadata: { visibilityRule: this.id === 'go' ? 'capitalized-name' : 'pub-modifier' },
      }));
  }

  extractRelationships(
    parseTree: unknown,
    context: LanguageAdapterSourceContext,
  ): readonly LanguageRelationshipDraft[] {
    const document = requireDocument(parseTree, this.id);
    const symbols = collectSymbols(document, context.filePath);
    const byName = new Map<string, SymbolRecord[]>();
    for (const record of symbols) {
      const sameName = byName.get(record.draft.name) ?? [];
      sameName.push(record);
      byName.set(record.draft.name, sameName);
    }
    const relationships: LanguageRelationshipDraft[] = [];
    for (const record of symbols) {
      const baseKinds: readonly [string, LanguageRelationshipDraft['relationshipType']][] = [
        ['extendsTypes', 'EXTENDS'],
        ['implementsTypes', 'IMPLEMENTS'],
      ];
      for (const [metadataKey, relationshipType] of baseKinds) {
        for (const base of stringArray(record.draft.metadata?.[metadataKey])) {
          const target = uniqueSymbolByName(byName, base);
          if (target === null || target.draft.key === record.draft.key) continue;
          relationships.push({
            key: `${relationshipType}:${record.draft.key}:${target.draft.key}`,
            sourceSymbolKey: record.draft.key,
            targetSymbolKey: target.draft.key,
            relationshipType,
            location: record.draft.location,
            evidence: [`tree-sitter-${this.id}:${metadataKey}`, `target=${base}`],
            confidence: 1,
            resolutionStatus: 'resolved-local',
            metadata: { nativeKind: record.draft.metadata?.['nativeKind'] ?? 'declaration' },
          });
        }
      }
      if (record.draft.kind === 'implementation') {
        const implementedType = stringValue(record.draft.metadata?.['implementedType']);
        const traitType = stringValue(record.draft.metadata?.['traitType']);
        if (implementedType !== undefined && traitType !== undefined) {
          const source = uniqueSymbolByName(byName, implementedType);
          const target = uniqueSymbolByName(byName, traitType);
          if (source !== null && target !== null && source.draft.key !== target.draft.key) {
            relationships.push({
              key: `implements:${source.draft.key}:${target.draft.key}`,
              sourceSymbolKey: source.draft.key,
              targetSymbolKey: target.draft.key,
              relationshipType: 'IMPLEMENTS',
              location: record.draft.location,
              evidence: [
                'tree-sitter-rust:impl-for',
                `trait=${traitType}`,
                `type=${implementedType}`,
              ],
              confidence: 1,
              resolutionStatus: 'resolved-local',
              metadata: { implementationSymbolKey: record.draft.key },
            });
          }
        }
      }
    }
    return relationships;
  }

  getDiagnostics(parseTree: unknown): readonly LanguageAdapterDiagnostic[] {
    const document = requireDocument(parseTree, this.id);
    const errors: Node[] = [];
    walk(document.tree.rootNode, (node) => {
      if ((node.type === 'ERROR' || node.isMissing) && errors.length < MAX_SYNTAX_DIAGNOSTICS) {
        errors.push(node);
      }
    });
    return errors.map((node) => ({
      code: 'SYNTAX_ERROR',
      severity: 'warning',
      message: `Tree-sitter reported a ${node.isMissing ? 'missing syntax token' : `syntax error node (${node.type})`}.`,
      line: node.startPosition.row + 1,
      column: codePointColumn(
        document.sourceText,
        node.startPosition.row,
        node.startPosition.column,
      ),
    }));
  }

  disposeParseTree(parseTree: unknown): void {
    requireDocument(parseTree, this.id).tree.delete();
  }

  resolveDependencies(
    imports: readonly LanguageImportDraft[],
    context: LanguageDependencyContext,
  ): readonly LanguageDependencyResolution[] {
    const paths = context.scannedSourceFiles
      .filter((file) => file.classification === 'source')
      .map((file) => file.relativePath);
    return imports.map((item) =>
      resolveImport(
        this.id,
        item,
        context.sourceFile.relativePath,
        paths,
        context.manifestContents,
      ),
    );
  }

  getCapabilities(): readonly AnalysisCapability[] {
    const canResolveInheritance = this.id === 'python' || this.id === 'java' || this.id === 'rust';
    const canResolveImplementation = this.id === 'java' || this.id === 'rust';
    return [
      { capability: 'syntaxParsing', status: 'supported', evidenceLevel: 'syntax' },
      { capability: 'symbolExtraction', status: 'supported', evidenceLevel: 'syntax' },
      {
        capability: 'importExtraction',
        status: 'partial',
        evidenceLevel: 'syntax',
        note: 'Static declaration-form imports are extracted; reflective or computed module loading is not discovered.',
      },
      {
        capability: 'exportExtraction',
        status: this.id === 'go' || this.id === 'rust' ? 'supported' : 'unsupported',
        evidenceLevel: this.id === 'go' || this.id === 'rust' ? 'syntax' : 'none',
        ...(this.id === 'python' || this.id === 'java'
          ? {
              note: 'This adapter does not emit a language-neutral export relation for this language.',
            }
          : {}),
      },
      {
        capability: 'dependencyResolution',
        status: 'partial',
        evidenceLevel: 'syntax',
        note: 'Bounded module-path and manifest matching emits only unique, scanned source-file targets.',
      },
      { capability: 'functionCallDiscovery', status: 'unsupported', evidenceLevel: 'none' },
      {
        capability: 'inheritanceDiscovery',
        status: canResolveInheritance ? 'partial' : 'unsupported',
        evidenceLevel: canResolveInheritance ? 'syntax' : 'none',
        ...(canResolveInheritance
          ? {
              note: 'Only explicit, unambiguous same-file base declarations are linked; no type checker runs.',
            }
          : {}),
      },
      {
        capability: 'interfaceImplementationDiscovery',
        status: canResolveImplementation ? 'partial' : 'unsupported',
        evidenceLevel: canResolveImplementation ? 'syntax' : 'none',
        ...(canResolveImplementation
          ? {
              note: 'Only explicit, unambiguous same-file interface or trait declarations are linked.',
            }
          : {}),
      },
      { capability: 'frameworkAnalysis', status: 'unsupported', evidenceLevel: 'none' },
    ];
  }
}

function collectSymbols(document: TreeSitterDocument, filePath: string): SymbolRecord[] {
  const records: SymbolRecord[] = [];
  const counts = new Map<string, number>();
  const visit = (node: Node, parentKey?: string): void => {
    if (records.length >= MAX_EXTRACTED_SYMBOLS) return;
    const descriptor = describeSymbol(document, node);
    let nextParent = parentKey;
    if (descriptor !== null) {
      const keyBase = `${descriptor.kind}:${node.startIndex}:${descriptor.name}`;
      const ordinal = counts.get(keyBase) ?? 0;
      counts.set(keyBase, ordinal + 1);
      const key = `${keyBase}:${ordinal}`;
      const parent =
        parentKey === undefined
          ? undefined
          : records.find((record) => record.draft.key === parentKey)?.draft;
      const qualifiedName =
        descriptor.qualifiedName ??
        (parent?.qualifiedName === undefined
          ? descriptor.name
          : `${parent.qualifiedName}.${descriptor.name}`);
      const draft: LanguageSymbolDraft = {
        key,
        name: descriptor.name,
        qualifiedName,
        kind: descriptor.kind,
        location: sourceLocation(document.sourceText, filePath, node),
        ...(parentKey === undefined ? {} : { parentKey }),
        exported: descriptor.exported,
        visibility: descriptor.visibility,
        metadata: {
          nativeKind: node.type,
          ...(descriptor.metadata ?? {}),
        },
      };
      records.push({ node, draft });
      nextParent = key;
    }
    for (const child of namedChildren(node)) visit(child, nextParent);
  };
  visit(document.tree.rootNode);
  return records;
}

interface SymbolDescription {
  readonly name: string;
  readonly kind: string;
  readonly exported: boolean | null;
  readonly visibility: LanguageSymbolDraft['visibility'];
  readonly qualifiedName?: string;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

interface ImportDescription {
  readonly specifier: string;
  readonly kind: string;
  readonly dynamic?: boolean;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

function describeSymbol(document: TreeSitterDocument, node: Node): SymbolDescription | null {
  switch (document.languageId) {
    case 'python':
      return describePythonSymbol(node);
    case 'java':
      return describeJavaSymbol(node);
    case 'go':
      return describeGoSymbol(node);
    case 'rust':
      return describeRustSymbol(node);
  }
}

function describePythonSymbol(node: Node): SymbolDescription | null {
  if (node.type === 'class_definition') {
    const name = fieldText(node, 'name');
    if (name === null) return null;
    const bases = namedChildren(field(node, 'superclasses')).map((child) => child.text);
    return {
      name,
      kind: 'class',
      exported: null,
      visibility: 'unknown',
      metadata: { extendsTypes: bases, exportClassification: 'not-modeled' },
    };
  }
  if (node.type === 'function_definition') {
    const name = fieldText(node, 'name');
    if (name === null) return null;
    return {
      name,
      kind: 'function',
      exported: null,
      visibility: 'unknown',
      metadata: { exportClassification: 'not-modeled' },
    };
  }
  return null;
}

function describeJavaSymbol(node: Node): SymbolDescription | null {
  if (
    node.type === 'class_declaration' ||
    node.type === 'interface_declaration' ||
    node.type === 'enum_declaration' ||
    node.type === 'record_declaration'
  ) {
    const name = fieldText(node, 'name');
    if (name === null) return null;
    const modifiers = javaModifiers(node);
    const visibility = javaVisibility(modifiers);
    const superclass = namedChildren(field(node, 'superclass')).map((child) => child.text);
    const interfaces = namedChildren(field(node, 'interfaces')).flatMap((child) =>
      namedChildren(child).map((type) => type.text),
    );
    const kind =
      node.type === 'interface_declaration'
        ? 'interface'
        : node.type === 'enum_declaration'
          ? 'enum'
          : node.type === 'record_declaration'
            ? 'record'
            : 'class';
    return {
      name,
      kind,
      exported: null,
      visibility,
      metadata: {
        exportClassification: 'module-exports-not-modeled',
        extendsTypes: superclass,
        implementsTypes: interfaces,
        nativeKind: node.type,
      },
    };
  }
  if (node.type === 'method_declaration' || node.type === 'constructor_declaration') {
    const name = fieldText(node, 'name');
    if (name === null) return null;
    const visibility = javaVisibility(javaModifiers(node));
    return {
      name,
      kind: node.type === 'constructor_declaration' ? 'constructor' : 'method',
      exported: null,
      visibility,
    };
  }
  return null;
}

function describeGoSymbol(node: Node): SymbolDescription | null {
  if (node.type === 'type_spec') {
    const name = fieldText(node, 'name');
    const typeNode = field(node, 'type');
    if (name === null || typeNode === null) return null;
    const kind =
      typeNode.type === 'struct_type'
        ? 'struct'
        : typeNode.type === 'interface_type'
          ? 'interface'
          : 'type';
    return {
      name,
      kind,
      exported: isGoExported(name),
      visibility: isGoExported(name) ? 'public' : 'package',
      metadata: { nativeKind: typeNode.type },
    };
  }
  if (node.type === 'function_declaration' || node.type === 'method_declaration') {
    const name = fieldText(node, 'name');
    if (name === null) return null;
    const receiver = field(node, 'receiver');
    const receiverType = receiver === null ? undefined : findFirstTypeName(receiver);
    return {
      name,
      kind: receiverType === undefined ? 'function' : 'method',
      exported: isGoExported(name),
      visibility: isGoExported(name) ? 'public' : 'package',
      ...(receiverType === undefined ? {} : { metadata: { receiverType } }),
    };
  }
  return null;
}

function describeRustSymbol(node: Node): SymbolDescription | null {
  if (
    node.type === 'struct_item' ||
    node.type === 'enum_item' ||
    node.type === 'trait_item' ||
    node.type === 'union_item' ||
    node.type === 'mod_item' ||
    node.type === 'type_item'
  ) {
    const name = fieldText(node, 'name');
    if (name === null) return null;
    const kind =
      node.type === 'struct_item'
        ? 'struct'
        : node.type === 'enum_item'
          ? 'enum'
          : node.type === 'trait_item'
            ? 'trait'
            : node.type === 'union_item'
              ? 'union'
              : node.type === 'mod_item'
                ? 'module'
                : 'type';
    const visibility = rustVisibility(node);
    return {
      name,
      kind,
      exported: visibility === 'public',
      visibility,
      metadata: { nativeKind: node.type },
    };
  }
  if (node.type === 'impl_item') {
    const implementedType = fieldText(node, 'type');
    const traitType = fieldText(node, 'trait');
    if (implementedType === null) return null;
    return {
      name:
        traitType === null ? `impl ${implementedType}` : `impl ${traitType} for ${implementedType}`,
      kind: 'implementation',
      exported: false,
      visibility: 'unknown',
      metadata: {
        implementedType,
        ...(traitType === null ? {} : { traitType }),
        nativeKind: node.type,
      },
    };
  }
  if (node.type === 'function_item' || node.type === 'function_signature_item') {
    const name = fieldText(node, 'name');
    if (name === null) return null;
    const visibility = rustVisibility(node);
    return {
      name,
      kind: 'function',
      exported: visibility === 'public',
      visibility,
      metadata: { nativeKind: node.type },
    };
  }
  return null;
}

function collectImports(
  document: TreeSitterDocument,
  filePath: string,
): Array<{ draft: LanguageImportDraft; node: Node }> {
  const imports: Array<{ draft: LanguageImportDraft; node: Node }> = [];
  let nextKey = 0;
  walk(document.tree.rootNode, (node) => {
    if (imports.length >= MAX_EXTRACTED_IMPORTS) return;
    const extracted = describeImports(document, node);
    for (const description of extracted) {
      if (imports.length >= MAX_EXTRACTED_IMPORTS) break;
      imports.push({
        node,
        draft: {
          key: `import:${node.startIndex}:${nextKey++}`,
          specifier: description.specifier,
          kind: description.kind,
          location: sourceLocation(document.sourceText, filePath, node),
          dynamic: description.dynamic ?? false,
          ...(description.metadata === undefined ? {} : { metadata: description.metadata }),
        },
      });
    }
  });
  return imports;
}

function describeImports(document: TreeSitterDocument, node: Node): readonly ImportDescription[] {
  switch (document.languageId) {
    case 'python':
      if (node.type === 'import_statement') {
        return namedChildren(node).flatMap((child) => {
          const imported = child.type === 'aliased_import' ? fieldText(child, 'name') : child.text;
          if (imported === null || imported === undefined || imported.trim().length === 0)
            return [];
          const alias = child.type === 'aliased_import' ? fieldText(child, 'alias') : null;
          return [
            {
              specifier: imported.trim(),
              kind: 'import',
              ...(alias === null ? {} : { metadata: { alias } }),
            },
          ];
        });
      }
      if (node.type === 'import_from_statement') {
        const moduleName = field(node, 'module_name');
        if (moduleName === null) return [];
        const importedNames = fieldChildren(node, 'name').map((child) => {
          if (child.type === 'aliased_import') {
            return {
              name: fieldText(child, 'name') ?? child.text,
              alias: fieldText(child, 'alias'),
            };
          }
          return { name: child.text, alias: null };
        });
        const specifier = moduleName.text;
        return [
          {
            specifier,
            kind: 'from-import',
            metadata: {
              importedNames: importedNames.map((item) => item.name),
              aliases: importedNames.flatMap((item) => (item.alias === null ? [] : [item.alias])),
              relativeLevel: leadingDots(specifier),
              modulePath: specifier.replace(/^\.+/, ''),
            },
          },
        ];
      }
      return [];
    case 'java':
      if (node.type !== 'import_declaration') return [];
      return [
        {
          specifier: node.text
            .replace(/^import\s+(?:static\s+)?/, '')
            .replace(/;\s*$/, '')
            .trim(),
          kind: node.text.includes('static') ? 'static-import' : 'import',
          metadata: { wildcard: node.text.includes('.*'), static: node.text.includes('static') },
        },
      ];
    case 'go': {
      if (node.type !== 'import_spec') return [];
      const pathNode = field(node, 'path');
      if (pathNode === null) return [];
      return [
        {
          specifier: unquote(pathNode.text),
          kind: 'package-import',
          metadata: { alias: fieldText(node, 'name') },
        },
      ];
    }
    case 'rust':
      if (node.type === 'use_declaration') {
        const argument = field(node, 'argument');
        if (argument === null) return [];
        return [
          {
            specifier: normalizeRustUsePath(argument.text),
            kind: 'use',
            metadata: { nativeKind: node.type },
          },
        ];
      }
      if (node.type === 'mod_item') {
        const name = fieldText(node, 'name');
        if (name === null) return [];
        return [
          { specifier: name, kind: 'module-declaration', metadata: { nativeKind: node.type } },
        ];
      }
      return [];
  }
}

function resolveImport(
  languageId: TreeSitterLanguageId,
  item: LanguageImportDraft,
  sourcePath: string,
  sourcePaths: readonly string[],
  manifests: ReadonlyMap<string, string>,
): LanguageDependencyResolution {
  const resolution =
    languageId === 'python'
      ? resolvePythonPath(item, sourcePath, sourcePaths)
      : languageId === 'java'
        ? resolveJavaPath(item.specifier, sourcePaths)
        : languageId === 'go'
          ? resolveGoPath(item.specifier, sourcePath, sourcePaths, manifests)
          : resolveRustPath(item, sourcePath, sourcePaths, manifests);
  if (resolution.targetPath !== undefined) {
    return {
      importKey: item.key,
      status: 'resolved-local',
      targetPath: resolution.targetPath,
      evidence: [`${languageId}-module-path matched scanned source file ${resolution.targetPath}`],
    };
  }
  const external = knownExternalImport(languageId, item.specifier, sourcePath, manifests);
  if (external !== null) {
    return {
      importKey: item.key,
      status: 'resolved-external',
      packageName: external.packageName,
      evidence: [external.evidence],
    };
  }
  if (resolution.status !== undefined && resolution.status !== 'unresolved') {
    return {
      importKey: item.key,
      status: resolution.status,
      ...(resolution.packageName === undefined ? {} : { packageName: resolution.packageName }),
      reason:
        resolution.reason ??
        'The import form is recognized, but this adapter cannot resolve it precisely.',
      ...(resolution.evidence === undefined ? {} : { evidence: resolution.evidence }),
    };
  }
  return {
    importKey: item.key,
    status: 'unresolved',
    reason: resolution.reason ?? `No unique in-repository ${languageId} module was found.`,
  };
}

interface ModuleResolutionDraft {
  readonly status?: AnalysisResolutionStatus;
  readonly targetPath?: string;
  readonly packageName?: string;
  readonly reason?: string;
  readonly evidence?: readonly string[];
}

function resolvePythonPath(
  item: LanguageImportDraft,
  sourcePath: string,
  sourcePaths: readonly string[],
): ModuleResolutionDraft {
  const specifier = item.specifier;
  const relativeLevel = Number(item.metadata?.['relativeLevel'] ?? 0);
  let baseSegments = dirname(sourcePath).split('/').filter(Boolean);
  if (relativeLevel > 1) {
    baseSegments = baseSegments.slice(0, Math.max(0, baseSegments.length - (relativeLevel - 1)));
  } else if (relativeLevel === 0) {
    baseSegments = [];
  }
  const modulePath = String(item.metadata?.['modulePath'] ?? specifier).replaceAll('.', '/');
  const requested = [...baseSegments, ...modulePath.split('/').filter(Boolean)].join('/');
  if (requested.length === 0) {
    return {
      status: 'unsupported',
      reason: 'An empty Python module path cannot be mapped to a project source file.',
    };
  }
  const candidates = [
    `${requested}.py`,
    `${requested}.pyi`,
    `${requested}/__init__.py`,
    `${requested}/__init__.pyi`,
  ];
  const found = resolveUnique(sourcePaths, candidates);
  if (found !== null) return { targetPath: found };
  if (candidates.some((candidate) => sourcePaths.includes(candidate))) {
    return {
      status: 'unresolved',
      reason: 'More than one Python source candidate matched the module path.',
    };
  }
  return { status: 'unresolved' };
}

function resolveJavaPath(specifier: string, sourcePaths: readonly string[]): ModuleResolutionDraft {
  if (specifier.includes('*')) {
    return {
      status: 'unsupported',
      reason: 'Java wildcard imports are not resolved to individual source files.',
    };
  }
  const segments = specifier.split('.').filter(Boolean);
  if (segments.length === 0)
    return { status: 'unsupported', reason: 'The Java import has no package path.' };
  const file = `${segments.join('/')}.java`;
  const matches = sourcePaths.filter((path) => path === file || path.endsWith(`/${file}`));
  const match = matches[0];
  if (matches.length === 1 && match !== undefined) return { targetPath: match };
  if (matches.length > 1)
    return { status: 'unresolved', reason: 'Multiple Java source files match the qualified type.' };
  return { status: 'unresolved' };
}

function resolveGoPath(
  specifier: string,
  sourcePath: string,
  sourcePaths: readonly string[],
  manifests: ReadonlyMap<string, string>,
): ModuleResolutionDraft {
  const goModEntry = closestManifest(sourcePath, manifests, 'go.mod');
  const modulePath = goModEntry?.content.match(/^\s*module\s+([^\s]+)\s*$/m)?.[1];
  if (
    goModEntry === null ||
    modulePath === undefined ||
    !(specifier === modulePath || specifier.startsWith(`${modulePath}/`))
  ) {
    return {
      status: 'unresolved',
      reason: 'No matching local Go module declaration was available for this package path.',
    };
  }
  const moduleRoot = dirname(goModEntry.path);
  const suffix = specifier === modulePath ? '' : specifier.slice(modulePath.length + 1);
  const requested = [moduleRoot, suffix].filter(Boolean).join('/');
  const packageFiles = sourcePaths
    .filter((path) => dirname(path) === requested && path.endsWith('.go'))
    .sort();
  const onlyPackageFile = packageFiles[0];
  if (packageFiles.length === 1 && onlyPackageFile !== undefined)
    return { targetPath: onlyPackageFile };
  if (packageFiles.length > 1) {
    return {
      status: 'unresolved',
      reason:
        'The Go import resolves to a package with multiple source files; file-level resolution would be ambiguous.',
    };
  }
  if (requested.length === 0 && sourcePaths.includes(sourcePath)) return { targetPath: sourcePath };
  return {
    status: 'unresolved',
    reason: 'No scanned Go source file was found in the imported package directory.',
  };
}

function resolveRustPath(
  item: LanguageImportDraft,
  sourcePath: string,
  sourcePaths: readonly string[],
  manifests: ReadonlyMap<string, string>,
): ModuleResolutionDraft {
  const currentDirectory = dirname(sourcePath);
  if (item.kind === 'module-declaration') {
    const module = item.specifier;
    const targetPath = resolveUnique(sourcePaths, [
      `${currentDirectory}/${module}.rs`,
      `${currentDirectory}/${module}/mod.rs`,
    ]);
    return targetPath === null ? { status: 'unresolved' } : { targetPath };
  }

  const braceIndex = item.specifier.indexOf('{');
  const hasGroupedNames = braceIndex >= 0;
  let path = hasGroupedNames ? item.specifier.slice(0, braceIndex) : item.specifier;
  if (path.endsWith('*')) path = path.slice(0, -1);
  while (path.endsWith('::')) path = path.slice(0, -2);

  let base: string;
  let modulePath: string;
  if (path.startsWith('crate::')) {
    const manifest = closestManifest(sourcePath, manifests, 'Cargo.toml');
    const manifestDirectory = manifest === null ? '' : dirname(manifest.path);
    const conventionalRoot = [manifestDirectory, 'src'].filter(Boolean).join('/');
    base = sourcePaths.some((candidate) => candidate.startsWith(`${conventionalRoot}/`))
      ? conventionalRoot
      : manifestDirectory || (sourcePath.startsWith('src/') ? 'src' : '');
    modulePath = path.slice('crate::'.length);
  } else if (path.startsWith('self::')) {
    base = currentDirectory;
    modulePath = path.slice('self::'.length);
  } else if (path.startsWith('super::')) {
    base = dirname(currentDirectory);
    modulePath = path.slice('super::'.length);
  } else {
    return {
      status: 'unresolved',
      reason:
        'Only explicit crate, self, super, and module-declaration paths are resolved locally.',
    };
  }

  const segments = modulePath.split('::').filter(Boolean);
  if (!hasGroupedNames && segments.length > 1) segments.pop();
  if (segments.length === 0) return { status: 'unresolved' };
  const requested = [base, ...segments].filter(Boolean).join('/');
  const matches = sourcePaths
    .filter((candidate) => candidate === `${requested}.rs` || candidate === `${requested}/mod.rs`)
    .sort();
  if (matches.length === 1) {
    const targetPath = matches[0];
    return targetPath === undefined ? { status: 'unresolved' } : { targetPath };
  }
  return matches.length > 1
    ? {
        status: 'unresolved',
        reason: 'The Rust module path matches more than one scanned source file.',
      }
    : { status: 'unresolved' };
}

function knownGoExternal(
  specifier: string,
  sourcePath: string,
  manifests: ReadonlyMap<string, string>,
): string | null {
  const goMod = closestManifest(sourcePath, manifests, 'go.mod')?.content ?? '';
  const required = new Set<string>();
  for (const line of goMod.split(/\r?\n/)) {
    const normalized = line.trim().replace(/^require\s+/, '');
    const [modulePath, version] = normalized.split(/\s+/);
    if (modulePath !== undefined && version?.startsWith('v')) required.add(modulePath);
  }
  return (
    [...required].find(
      (dependency) => specifier === dependency || specifier.startsWith(`${dependency}/`),
    ) ?? null
  );
}

function knownExternalImport(
  languageId: TreeSitterLanguageId,
  specifier: string,
  sourcePath: string,
  manifests: ReadonlyMap<string, string>,
): { readonly packageName: string; readonly evidence: string } | null {
  if (languageId === 'java' && (specifier.startsWith('java.') || specifier.startsWith('javax.'))) {
    return {
      packageName: specifier.split('.').slice(0, 2).join('.'),
      evidence: `Java platform package prefix in import ${specifier}`,
    };
  }
  if (languageId === 'python') {
    const root = specifier.replace(/^\.+/, '').split('.')[0] ?? '';
    if (PYTHON_STDLIB_ROOTS.has(root)) {
      return { packageName: root, evidence: `Python standard-library root ${root}` };
    }
    const declaredPackage = findPythonRequirement(root, sourcePath, manifests);
    return declaredPackage === null
      ? null
      : {
          packageName: declaredPackage,
          evidence: `Python dependency manifest declares ${declaredPackage}`,
        };
  }
  if (languageId === 'go') {
    const root = specifier.split('/')[0] ?? '';
    if (GO_STDLIB_ROOTS.has(root)) {
      return { packageName: root, evidence: `Go standard-library root ${root}` };
    }
    const declared = knownGoExternal(specifier, sourcePath, manifests);
    return declared === null
      ? null
      : { packageName: declared, evidence: `go.mod requirement ${declared}` };
  }
  if (languageId === 'rust') {
    const root = specifier.split('::')[0] ?? '';
    if (['std', 'core', 'alloc'].includes(root)) {
      return { packageName: root, evidence: `Rust standard-library crate ${root}` };
    }
    const manifest = closestManifest(sourcePath, manifests, 'Cargo.toml');
    if (manifest !== null && cargoDeclaresDependency(manifest.content, root)) {
      return { packageName: root, evidence: `Cargo.toml declares dependency ${root}` };
    }
  }
  return null;
}

const PYTHON_STDLIB_ROOTS = new Set([
  'abc',
  'argparse',
  'array',
  'ast',
  'asyncio',
  'base64',
  'bisect',
  'builtins',
  'calendar',
  'collections',
  'concurrent',
  'contextlib',
  'copy',
  'csv',
  'ctypes',
  'dataclasses',
  'datetime',
  'decimal',
  'enum',
  'errno',
  'functools',
  'gc',
  'getopt',
  'getpass',
  'glob',
  'gzip',
  'hashlib',
  'heapq',
  'hmac',
  'html',
  'http',
  'importlib',
  'inspect',
  'io',
  'itertools',
  'json',
  'logging',
  'math',
  'multiprocessing',
  'operator',
  'os',
  'pathlib',
  'pickle',
  'platform',
  'queue',
  'random',
  're',
  'shutil',
  'signal',
  'socket',
  'sqlite3',
  'statistics',
  'string',
  'struct',
  'subprocess',
  'sys',
  'tempfile',
  'textwrap',
  'threading',
  'time',
  'traceback',
  'types',
  'typing',
  'unittest',
  'urllib',
  'uuid',
  'warnings',
  'weakref',
  'xml',
  'zipfile',
]);

const GO_STDLIB_ROOTS = new Set([
  'archive',
  'bufio',
  'bytes',
  'cmp',
  'compress',
  'container',
  'context',
  'crypto',
  'database',
  'debug',
  'embed',
  'encoding',
  'errors',
  'expvar',
  'flag',
  'fmt',
  'go',
  'hash',
  'html',
  'image',
  'index',
  'io',
  'log',
  'maps',
  'math',
  'mime',
  'net',
  'os',
  'path',
  'plugin',
  'reflect',
  'regexp',
  'runtime',
  'slices',
  'sort',
  'strconv',
  'strings',
  'sync',
  'syscall',
  'testing',
  'text',
  'time',
  'unicode',
  'unique',
  'unsafe',
]);

function findPythonRequirement(
  root: string,
  sourcePath: string,
  manifests: ReadonlyMap<string, string>,
): string | null {
  const normalizedRoot = normalizePythonPackageName(root);
  if (normalizedRoot.length === 0) return null;
  const requirements = closestManifest(sourcePath, manifests, 'requirements.txt');
  if (requirements !== null) {
    for (const line of requirements.content.split(/\r?\n/)) {
      const candidate = line
        .split('#', 1)[0]
        ?.trim()
        .match(/^([A-Za-z0-9_.-]+)/)?.[1];
      if (candidate !== undefined && normalizePythonPackageName(candidate) === normalizedRoot)
        return candidate;
    }
  }
  const pyproject = closestManifest(sourcePath, manifests, 'pyproject.toml');
  if (pyproject !== null) {
    const projectSection = pyproject.content.match(/^\[project\]([\s\S]*?)(?=^\[|$)/m)?.[1] ?? '';
    const projectDependencies =
      projectSection.match(/^\s*dependencies\s*=\s*\[([\s\S]*?)\]/m)?.[1] ?? '';
    const poetrySection =
      pyproject.content.match(/^\[tool\.poetry\.dependencies\]([\s\S]*?)(?=^\[|$)/m)?.[1] ?? '';
    const candidates = [
      ...[...projectDependencies.matchAll(/["']\s*([A-Za-z0-9_.-]+)/g)].map(
        (match) => match[1] ?? '',
      ),
      ...[...poetrySection.matchAll(/^\s*["']?([A-Za-z0-9_.-]+)["']?\s*=/gm)].map(
        (match) => match[1] ?? '',
      ),
    ];
    const match = candidates.find(
      (candidate) => normalizePythonPackageName(candidate) === normalizedRoot,
    );
    if (match !== undefined && match.length > 0) return match;
  }
  return null;
}

function normalizePythonPackageName(name: string): string {
  return name.trim().toLowerCase().replaceAll('_', '-').replaceAll('.', '-');
}

function closestManifest(
  sourcePath: string,
  manifests: ReadonlyMap<string, string>,
  basename: string,
): { readonly path: string; readonly content: string } | null {
  const candidates = [...manifests.entries()]
    .filter(
      ([path]) => path.slice(path.lastIndexOf('/') + 1).toLowerCase() === basename.toLowerCase(),
    )
    .filter(([path]) => {
      const directory = dirname(path);
      return directory.length === 0 || sourcePath.startsWith(`${directory}/`);
    })
    .sort(
      (left, right) =>
        dirname(right[0]).length - dirname(left[0]).length || compareText(left[0], right[0]),
    );
  const selected = candidates[0];
  return selected === undefined ? null : { path: selected[0], content: selected[1] };
}

function cargoDeclaresDependency(manifest: string, crate: string): boolean {
  const escaped = escapeRegExp(crate);
  return (
    new RegExp(`^\\s*${escaped}\\s*=`, 'm').test(manifest) ||
    new RegExp(`^\\s*\\[dependencies\\.${escaped}\\]\\s*$`, 'm').test(manifest)
  );
}

function resolveUnique(paths: readonly string[], candidates: readonly string[]): string | null {
  const accepted = new Set(paths);
  const matches = [...new Set(candidates)].filter((candidate) => accepted.has(candidate)).sort();
  return matches.length === 1 ? (matches[0] ?? null) : null;
}

function field(node: Node, name: string): Node | null {
  return node.childForFieldName(name);
}

function fieldText(node: Node, name: string): string | null {
  const child = field(node, name);
  return child === null ? null : child.text;
}

function namedChildren(node: Node | null): Node[] {
  return node === null ? [] : node.namedChildren.filter((child): child is Node => child !== null);
}

function fieldChildren(node: Node, name: string): Node[] {
  const result: Node[] = [];
  for (let index = 0; index < node.childCount; index += 1) {
    if (node.fieldNameForChild(index) === name) {
      const child = node.child(index);
      if (child !== null && child.isNamed) result.push(child);
    }
  }
  return result;
}

function findFirstTypeName(node: Node): string | undefined {
  let result: string | undefined;
  walk(node, (candidate) => {
    if (
      result === undefined &&
      (candidate.type === 'type_identifier' || candidate.type === 'identifier')
    ) {
      result = candidate.text.replace(/^\*/, '');
    }
  });
  return result;
}

function walk(node: Node, visit: (node: Node) => void): void {
  const stack = [node];
  while (stack.length > 0) {
    const current = stack.pop();
    if (current === undefined) continue;
    visit(current);
    const children = namedChildren(current);
    for (let index = children.length - 1; index >= 0; index -= 1) {
      const child = children[index];
      if (child !== undefined) stack.push(child);
    }
  }
}

function sourceLocation(sourceText: string, filePath: string, node: Node) {
  return {
    filePath,
    startLine: node.startPosition.row + 1,
    startColumn: codePointColumn(sourceText, node.startPosition.row, node.startPosition.column),
    endLine: node.endPosition.row + 1,
    endColumn: codePointColumn(sourceText, node.endPosition.row, node.endPosition.column),
  };
}

function codePointColumn(sourceText: string, zeroBasedRow: number, byteColumn: number): number {
  const line = sourceText.split(/\r?\n/)[zeroBasedRow] ?? '';
  const bytes = Buffer.from(line, 'utf8').subarray(0, byteColumn);
  return [...bytes.toString('utf8')].length + 1;
}

function javaModifiers(node: Node): string {
  return namedChildren(node).find((child) => child.type === 'modifiers')?.text ?? '';
}

function javaVisibility(modifiers: string): LanguageSymbolDraft['visibility'] {
  if (/(^|\s)public(\s|$)/.test(modifiers)) return 'public';
  if (/(^|\s)protected(\s|$)/.test(modifiers)) return 'protected';
  if (/(^|\s)private(\s|$)/.test(modifiers)) return 'private';
  return 'package';
}

function rustVisibility(node: Node): LanguageSymbolDraft['visibility'] {
  const modifier = namedChildren(node).find((child) => child.type === 'visibility_modifier');
  if (modifier === undefined) return 'private';
  return modifier.text === 'pub' ? 'public' : 'protected';
}

function isGoExported(name: string): boolean {
  const first = [...name][0];
  return (
    first !== undefined &&
    first.toLocaleUpperCase('en-US') === first &&
    first.toLocaleLowerCase('en-US') !== first
  );
}

function uniqueSymbolByName(
  byName: ReadonlyMap<string, readonly SymbolRecord[]>,
  name: string,
): SymbolRecord | null {
  const matches = byName.get(name) ?? [];
  return matches.length === 1 ? (matches[0] ?? null) : null;
}

function stringArray(value: unknown): readonly string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === 'string')
    : [];
}

function stringValue(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function leadingDots(value: string): number {
  return value.match(/^\.+/)?.[0].length ?? 0;
}

function unquote(value: string): string {
  if (value.length >= 2 && value[0] === '"' && value.at(-1) === '"') {
    try {
      const parsed: unknown = JSON.parse(value);
      return typeof parsed === 'string' ? parsed : value.slice(1, -1);
    } catch {
      return value.slice(1, -1);
    }
  }
  return value.replace(/^`|`$/g, '');
}

function normalizeRustUsePath(value: string): string {
  return value
    .trim()
    .replace(/;\s*$/, '')
    .replace(/\s+as\s+\w+$/, '');
}

function dirname(path: string): string {
  const slash = path.lastIndexOf('/');
  return slash < 0 ? '' : path.slice(0, slash);
}

function requireDocument(
  value: unknown,
  expectedLanguage: TreeSitterLanguageId,
): TreeSitterDocument {
  if (
    typeof value !== 'object' ||
    value === null ||
    !('languageId' in value) ||
    value.languageId !== expectedLanguage ||
    !('tree' in value) ||
    !('sourceText' in value)
  ) {
    throw new TypeError(
      `The ${expectedLanguage} adapter received a parse tree from another adapter.`,
    );
  }
  return value as TreeSitterDocument;
}

async function initializeTreeSitter(): Promise<void> {
  runtimeReady ??= TreeSitter.Parser.init({
    locateFile: (file) => join(TREE_SITTER_WASM_DIRECTORY, file),
  });
  await runtimeReady;
}

function loadLanguage(languageId: TreeSitterLanguageId): Promise<TreeSitter.Language> {
  let pending = loadedLanguages.get(languageId);
  if (pending === undefined) {
    const wasmPath = require.resolve(
      `@vscode/tree-sitter-wasm/wasm/tree-sitter-${GRAMMAR_NAMES[languageId]}.wasm`,
    );
    pending = TreeSitter.Language.load(wasmPath);
    loadedLanguages.set(languageId, pending);
  }
  return pending;
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
