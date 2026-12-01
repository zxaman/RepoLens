import ts from 'typescript';
import type { AnalysisCapability, ScanFile } from '@repolens/shared';
import type {
  LanguageAdapter,
  ParsedSourceFile,
  LanguageAdapterDiagnostic,
  LanguageAdapterSourceContext,
  LanguageDependencyContext,
  LanguageDependencyResolution,
  LanguageExportDraft,
  LanguageImportDraft,
  LanguageRelationshipDraft,
  LanguageSymbolDraft,
} from '@repolens/core';
import { TypeScriptParser } from './typescript-parser.js';

const TYPESCRIPT_EXTENSIONS = [
  '.ts',
  '.tsx',
  '.mts',
  '.cts',
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
] as const;

interface TypeScriptParseTree {
  readonly filePath: string;
  readonly parsed: ParsedSourceFile;
}

export class TypeScriptJavaScriptAdapter implements LanguageAdapter {
  readonly id = 'typescript-javascript';
  readonly displayName = 'TypeScript and JavaScript';
  readonly displayNames = ['TypeScript', 'JavaScript'] as const;
  readonly supportedExtensions = TYPESCRIPT_EXTENSIONS;
  readonly parserName = 'typescript-compiler-api';
  readonly parserVersion = ts.version;

  constructor(private readonly parser = new TypeScriptParser()) {}

  detect(file: ScanFile): boolean {
    return (
      this.displayNames.some((name) => name === file.language) &&
      this.supportedExtensions.some((extension) => extension === file.extension.toLowerCase())
    );
  }

  parse(context: LanguageAdapterSourceContext): TypeScriptParseTree {
    return {
      filePath: context.filePath,
      parsed: this.parser.parse(context.filePath, context.sourceText),
    };
  }

  extractSymbols(parseTree: unknown): readonly LanguageSymbolDraft[] {
    const parsed = requireParsed(parseTree).parsed;
    return parsed.symbols.map((symbol) => ({
      key: symbol.key,
      name: symbol.name,
      kind: symbol.kind,
      location: symbol.location,
      ...(symbol.parentKey === undefined ? {} : { parentKey: symbol.parentKey }),
      exported: symbol.exported,
      visibility: 'unknown',
      metadata: {
        ...(symbol.semanticRole === undefined ? {} : { semanticRole: symbol.semanticRole }),
      },
    }));
  }

  extractImports(parseTree: unknown): readonly LanguageImportDraft[] {
    const parsed = requireParsed(parseTree).parsed;
    return parsed.imports.map((item) => ({
      key: item.key,
      specifier: item.specifier,
      kind: item.kind,
      location: item.location,
      dynamic: item.kind === 'dynamic',
      metadata: {
        isTypeOnly: item.isTypeOnly,
        bindings: item.bindings.map((binding) => ({ ...binding })),
      },
    }));
  }

  extractExports(parseTree: unknown): readonly LanguageExportDraft[] {
    const parsed = requireParsed(parseTree).parsed;
    return parsed.exports.map((item) => {
      const localSymbols =
        item.localName === undefined
          ? []
          : parsed.symbols.filter((symbol) => symbol.name === item.localName);
      const localSymbolKey = localSymbols.length === 1 ? localSymbols[0]?.key : undefined;
      return {
        key: item.key,
        name: item.name,
        ...(localSymbolKey === undefined ? {} : { localSymbolKey }),
        ...(item.source === undefined ? {} : { sourceSpecifier: item.source }),
        location: item.location,
        metadata: { kind: item.kind, isTypeOnly: item.isTypeOnly },
      };
    });
  }

  extractRelationships(): readonly LanguageRelationshipDraft[] {
    return [];
  }

  getDiagnostics(parseTree: unknown): readonly LanguageAdapterDiagnostic[] {
    return requireParsed(parseTree).parsed.diagnostics.map((diagnostic) => ({
      code: diagnostic.code,
      severity: diagnostic.code === 'PARSE_ERROR' ? 'warning' : 'info',
      message: diagnostic.message,
      ...(diagnostic.line === undefined ? {} : { line: diagnostic.line }),
      ...(diagnostic.column === undefined ? {} : { column: diagnostic.column }),
    }));
  }

  resolveDependencies(
    imports: readonly LanguageImportDraft[],
    context: LanguageDependencyContext,
  ): readonly LanguageDependencyResolution[] {
    const scanned = new Set(
      context.scannedSourceFiles
        .filter((file) => file.classification === 'source')
        .map((file) => file.relativePath),
    );
    return imports.map((item) => {
      if (item.specifier.startsWith('./') || item.specifier.startsWith('../')) {
        const resolved = resolveTypeScriptPath(
          context.sourceFile.relativePath,
          item.specifier,
          scanned,
        );
        return resolved === null
          ? {
              importKey: item.key,
              status: 'unresolved',
              reason:
                'No unique TypeScript or JavaScript source file matched the relative specifier.',
            }
          : {
              importKey: item.key,
              status: 'resolved-local',
              targetPath: resolved,
              evidence: [`relative module path matched scanned file ${resolved}`],
            };
      }
      if (item.specifier.startsWith('node:')) {
        return {
          importKey: item.key,
          status: 'resolved-external',
          packageName: item.specifier,
          evidence: ['Node.js built-in module scheme'],
        };
      }
      if (isBareSpecifier(item.specifier)) {
        return {
          importKey: item.key,
          status: 'resolved-external',
          packageName: getPackageName(item.specifier),
          evidence: ['bare package-style module specifier; installation is not verified'],
        };
      }
      return {
        importKey: item.key,
        status: item.dynamic ? 'dynamic' : 'unsupported',
        reason: 'This module specifier does not match the adapter supported resolution patterns.',
      };
    });
  }

  getCapabilities(): readonly AnalysisCapability[] {
    return [
      { capability: 'syntaxParsing', status: 'supported', evidenceLevel: 'syntax' },
      { capability: 'symbolExtraction', status: 'supported', evidenceLevel: 'syntax' },
      { capability: 'importExtraction', status: 'supported', evidenceLevel: 'syntax' },
      { capability: 'exportExtraction', status: 'supported', evidenceLevel: 'syntax' },
      {
        capability: 'dependencyResolution',
        status: 'partial',
        evidenceLevel: 'syntax',
        note: 'Relative source paths and bare package specifiers are classified; tsconfig aliases remain in the legacy analysis pipeline.',
      },
      { capability: 'functionCallDiscovery', status: 'unsupported', evidenceLevel: 'none' },
      { capability: 'inheritanceDiscovery', status: 'unsupported', evidenceLevel: 'none' },
      {
        capability: 'interfaceImplementationDiscovery',
        status: 'unsupported',
        evidenceLevel: 'none',
      },
      { capability: 'frameworkAnalysis', status: 'unsupported', evidenceLevel: 'none' },
    ];
  }
}

function requireParsed(value: unknown): TypeScriptParseTree {
  if (
    typeof value !== 'object' ||
    value === null ||
    !('parsed' in value) ||
    !('filePath' in value)
  ) {
    throw new TypeError('The TypeScript adapter received an invalid parse result.');
  }
  return value as TypeScriptParseTree;
}

function resolveTypeScriptPath(
  sourcePath: string,
  specifier: string,
  scannedPaths: ReadonlySet<string>,
): string | null {
  const parent = sourcePath.includes('/') ? sourcePath.slice(0, sourcePath.lastIndexOf('/')) : '';
  const combined = `${parent.length > 0 ? `${parent}/` : ''}${specifier}`;
  const segments: string[] = [];
  for (const segment of combined.split('/')) {
    if (segment === '' || segment === '.') continue;
    if (segment === '..') {
      if (segments.length === 0) return null;
      segments.pop();
    } else {
      segments.push(segment);
    }
  }
  const requested = segments.join('/');
  const extension = requested.slice(requested.lastIndexOf('/') + 1).match(/\.[^.]+$/)?.[0] ?? '';
  const extensions = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs', '.d.ts'];
  const candidates =
    extension.length === 0
      ? [
          ...extensions.map((item) => `${requested}${item}`),
          ...extensions.map((item) => `${requested}/index${item}`),
        ]
      : extension === '.js'
        ? [
            requested.slice(0, -extension.length) + '.ts',
            requested.slice(0, -extension.length) + '.tsx',
            requested.slice(0, -extension.length) + '.d.ts',
          ]
        : extension === '.jsx'
          ? [requested.slice(0, -extension.length) + '.tsx']
          : extension === '.mjs'
            ? [requested.slice(0, -extension.length) + '.mts']
            : extension === '.cjs'
              ? [requested.slice(0, -extension.length) + '.cts']
              : [];
  const matches = [...new Set(candidates)]
    .filter((candidate) => scannedPaths.has(candidate))
    .sort();
  return matches.length === 1 ? (matches[0] ?? null) : null;
}

function isBareSpecifier(specifier: string): boolean {
  return (
    specifier.length > 0 &&
    !specifier.startsWith('.') &&
    !specifier.startsWith('/') &&
    !specifier.startsWith('#') &&
    !/^[A-Za-z]:[\\/]/.test(specifier) &&
    !specifier.includes('\\')
  );
}

function getPackageName(specifier: string): string {
  if (specifier.startsWith('@')) {
    return specifier.split('/').slice(0, 2).join('/');
  }
  return specifier.split('/')[0] ?? specifier;
}
