import type { Analyzer } from '@repolens/core';

export interface LanguageDefinition {
  readonly id: string;
  readonly displayName: string;
  readonly extensions: readonly `.${string}`[];
}

/** Generic parser extension point retained for consumers of the Phase 4 parser contract. */
export interface LanguageParser<TSyntaxTree> {
  readonly language: LanguageDefinition;
  parse(filePath: string, sourceText: string): Promise<TSyntaxTree>;
}

/** Language-specific analysis stages can use the common core analyzer contract. */
export interface LanguageAnalyzer<TResult> extends Analyzer<TResult> {
  readonly language: LanguageDefinition;
}

export { LanguageAdapterRegistry, FrameworkAnalyzerRegistry } from './adapter-registry.js';
export {
  createDefaultFrameworkAnalyzerRegistry,
  createDefaultLanguageAdapterRegistry,
} from './default-registries.js';
export { TreeSitterLanguageAdapter } from './tree-sitter-language-adapter.js';
export { TypeScriptJavaScriptAdapter } from './typescript-language-adapter.js';
export { TypeScriptParser } from './typescript-parser.js';
export type {
  FrameworkAnalyzer,
  FrameworkAnalyzerContext,
  FrameworkAnalyzerResult,
  LanguageAdapter,
  LanguageAdapterDiagnostic,
  LanguageAdapterSourceContext,
  LanguageDependencyContext,
  LanguageDependencyResolution,
  LanguageExportDraft,
  LanguageImportDraft,
  LanguageRelationshipDraft,
  LanguageSymbolDraft,
  ParsedDiagnostic,
  ParsedExport,
  ParsedImport,
  ParsedPathMapping,
  ParsedResolutionConfig,
  ParsedResolutionConfigResult,
  ParsedSourceFile,
  ParsedSymbol,
  StaticAnalysisParser,
} from '@repolens/core';
