import type {
  AnalysisCapability,
  AnalysisRelationshipType,
  AnalysisResolutionStatus,
  AnalysisSourceLocation,
  AnalysisVisibility,
  ScanFile,
} from '@repolens/shared';

export interface LanguageAdapterSourceContext {
  readonly filePath: string;
  readonly language: string;
  readonly sourceText: string;
  readonly signal?: { readonly aborted: boolean };
}

export interface LanguageSymbolDraft {
  readonly key: string;
  readonly name: string;
  readonly qualifiedName?: string;
  /** Native kinds remain language-specific strings; the graph never needs to reinterpret them. */
  readonly kind: string;
  readonly location: AnalysisSourceLocation;
  readonly parentKey?: string;
  /** Null means the language or adapter does not provide a dependable export classification. */
  readonly exported: boolean | null;
  readonly visibility: AnalysisVisibility;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export interface LanguageImportDraft {
  readonly key: string;
  readonly specifier: string;
  readonly kind: string;
  readonly location: AnalysisSourceLocation;
  readonly dynamic: boolean;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export interface LanguageExportDraft {
  readonly key: string;
  readonly name: string;
  readonly localSymbolKey?: string;
  readonly sourceSpecifier?: string;
  readonly location: AnalysisSourceLocation;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export interface LanguageRelationshipDraft {
  readonly key: string;
  readonly sourceSymbolKey: string;
  readonly targetSymbolKey?: string;
  readonly relationshipType: Exclude<AnalysisRelationshipType, 'CONTAINS' | 'IMPORTS' | 'EXPORTS'>;
  readonly location: AnalysisSourceLocation;
  readonly evidence: readonly string[];
  readonly confidence: number;
  readonly resolutionStatus: AnalysisResolutionStatus;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export interface LanguageDependencyResolution {
  readonly importKey: string;
  readonly status: AnalysisResolutionStatus;
  readonly targetPath?: string;
  readonly packageName?: string;
  readonly reason?: string;
  readonly evidence?: readonly string[];
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export interface LanguageAdapterDiagnostic {
  readonly code: string;
  readonly severity: 'info' | 'warning' | 'error';
  readonly message: string;
  readonly line?: number;
  readonly column?: number;
}

export interface LanguageDependencyContext {
  readonly sourceFile: ScanFile;
  readonly scannedSourceFiles: readonly ScanFile[];
  readonly manifestContents: ReadonlyMap<string, string>;
}

/**
 * Language-specific parsing is isolated behind this contract. Core orchestrates safe reads,
 * cancellation, bounded work, IR validation, and graph construction; adapters own syntax and
 * module-system details and must report only capabilities they actually implement.
 */
export interface LanguageAdapter {
  readonly id: string;
  readonly displayName: string;
  readonly displayNames: readonly string[];
  readonly supportedExtensions: readonly string[];
  readonly parserName: string;
  readonly parserVersion: string;
  detect(file: ScanFile): boolean;
  parse(context: LanguageAdapterSourceContext): unknown | Promise<unknown>;
  extractSymbols(
    parseTree: unknown,
    context: LanguageAdapterSourceContext,
  ): readonly LanguageSymbolDraft[];
  extractImports(
    parseTree: unknown,
    context: LanguageAdapterSourceContext,
  ): readonly LanguageImportDraft[];
  extractExports(
    parseTree: unknown,
    context: LanguageAdapterSourceContext,
  ): readonly LanguageExportDraft[];
  extractRelationships(
    parseTree: unknown,
    context: LanguageAdapterSourceContext,
  ): readonly LanguageRelationshipDraft[];
  getDiagnostics?(
    parseTree: unknown,
    context: LanguageAdapterSourceContext,
  ): readonly LanguageAdapterDiagnostic[];
  disposeParseTree?(parseTree: unknown): void;
  resolveDependencies(
    imports: readonly LanguageImportDraft[],
    context: LanguageDependencyContext,
  ): readonly LanguageDependencyResolution[] | Promise<readonly LanguageDependencyResolution[]>;
  getCapabilities(): readonly AnalysisCapability[];
}

export interface FrameworkAnalyzerContext {
  readonly analysisId: string;
  readonly projectId: string;
  readonly scanId: string;
}

export interface FrameworkAnalyzerResult {
  readonly framework: string;
  readonly confidence: number;
  readonly symbols: readonly {
    readonly sourceSymbolId: string;
    readonly role: string;
    readonly metadata?: Readonly<Record<string, unknown>>;
  }[];
  readonly relationships: readonly {
    readonly id: string;
    readonly sourceId: string;
    readonly targetId?: string;
    readonly relationshipType: AnalysisRelationshipType;
    readonly language: string;
    readonly sourceLocation?: AnalysisSourceLocation;
    readonly evidence: readonly string[];
    readonly confidence: number;
    readonly resolutionStatus: AnalysisResolutionStatus;
    readonly metadata?: Readonly<Record<string, unknown>>;
  }[];
}

/** Framework analyzers consume normalized IR records, never parser-specific syntax trees. */
export interface FrameworkAnalyzer {
  readonly id: string;
  readonly name: string;
  detect(input: {
    readonly languages: readonly string[];
    readonly technologies: readonly string[];
    readonly sourceFiles: readonly { readonly path: string; readonly language: string }[];
  }): boolean;
  analyze(
    input: import('@repolens/shared').AnalysisIR,
    context: FrameworkAnalyzerContext,
  ): FrameworkAnalyzerResult | Promise<FrameworkAnalyzerResult>;
  getCapabilities(): readonly AnalysisCapability[];
}
