import { ANALYSIS_IR_SCHEMA_VERSION, analysisIRSchema, scanResultSchema } from '@repolens/shared';
import type {
  AnalysisCapability,
  AnalysisFileType,
  AnalysisIR,
  AnalysisIRDiagnostic,
  AnalysisRelationshipIR,
  AnalysisResolutionStatus,
  AnalysisSourceFileIR,
  AnalysisSymbolIR,
  LanguageAnalysisCoverage,
  ScanFile,
  ScanResult,
} from '@repolens/shared';
import type {
  LanguageAdapter,
  LanguageAdapterDiagnostic,
  LanguageAdapterSourceContext,
  LanguageDependencyResolution,
} from './language-adapter.types.js';
import { STATIC_ANALYSIS_LIMITS } from './static-analysis.js';

type JsonMetadataValue =
  null | string | number | boolean | JsonMetadataValue[] | { [key: string]: JsonMetadataValue };

const IR_LIMITS = Object.freeze({
  maxFiles: 10_000,
  maxSymbols: STATIC_ANALYSIS_LIMITS.maxSymbols,
  maxRelationships: STATIC_ANALYSIS_LIMITS.maxRelationships,
  maxManifestFiles: 100,
  maxManifestFileBytes: 512 * 1024,
  maxTotalManifestBytes: 4 * 1024 * 1024,
  maxDiagnostics: STATIC_ANALYSIS_LIMITS.maxDiagnostics,
});

export interface AnalyzeScanIROptions {
  readonly analysisId: string;
  readonly scan: ScanResult;
  readonly fileSystem: {
    readTextFile(relativePath: string, maxBytes: number): Promise<string | null>;
    yieldToEventLoop?(): Promise<void>;
  };
  readonly adapters: readonly LanguageAdapter[];
  readonly signal?: { readonly aborted: boolean };
  readonly onProgress?: (progress: {
    readonly filesTotal: number;
    readonly filesProcessed: number;
    readonly currentPath?: string;
  }) => void;
  readonly maxConcurrency?: number;
  readonly now?: () => Date;
}

interface SelectedSource {
  readonly file: ScanFile;
  readonly adapter: LanguageAdapter | null;
  readonly language: string;
}

interface ParsedFileAnalysis {
  readonly file: ScanFile;
  readonly adapter: LanguageAdapter;
  readonly language: string;
  readonly symbols: ReturnType<LanguageAdapter['extractSymbols']>;
  readonly imports: ReturnType<LanguageAdapter['extractImports']>;
  readonly exports: ReturnType<LanguageAdapter['extractExports']>;
  readonly relationships: ReturnType<LanguageAdapter['extractRelationships']>;
  readonly diagnostics: readonly AnalysisIRDiagnostic[];
  readonly partial: boolean;
}

interface FileState {
  readonly selected: SelectedSource;
  status: AnalysisSourceFileIR['analysisStatus'];
  diagnostic?: AnalysisIRDiagnostic;
}

type DiagnosticSink = (diagnostic: AnalysisIRDiagnostic) => void;

/**
 * Runs registered language adapters over a validated scan inventory and emits a versioned common
 * IR. Parsing remains local, bounded, and syntax-only unless an adapter explicitly reports more.
 */
export async function analyzeScanToIR(options: AnalyzeScanIROptions): Promise<AnalysisIR> {
  const scan = scanResultSchema.parse(options.scan);
  const now = options.now ?? (() => new Date());
  const startedAt = now();
  const signal = options.signal ?? NEVER_CANCELLED;
  const diagnostics: AnalysisIRDiagnostic[] = [];
  let diagnosticsTruncated = false;
  const addDiagnostic: DiagnosticSink = (diagnostic) => {
    if (diagnostics.length < IR_LIMITS.maxDiagnostics - 1) {
      diagnostics.push(diagnostic);
    } else if (!diagnosticsTruncated) {
      diagnosticsTruncated = true;
      diagnostics.push({
        code: 'RESULT_LIMIT_REACHED',
        severity: 'warning',
        message: 'Additional analysis-IR diagnostics were omitted to keep the result bounded.',
      });
    }
  };
  const reportProgress = (
    progress: Parameters<NonNullable<AnalyzeScanIROptions['onProgress']>>[0],
  ): void => {
    try {
      options.onProgress?.(progress);
    } catch {
      // Progress observers cannot interrupt local source analysis.
    }
  };

  if (scan.status === 'cancelled') {
    addDiagnostic({
      code: 'SCAN_INCOMPLETE',
      severity: 'warning',
      message:
        'The source inventory came from a cancelled scan and may not include every project file.',
    });
  } else if (scan.status === 'failed') {
    addDiagnostic({
      code: 'SCAN_FAILED',
      severity: 'error',
      message: 'The source inventory came from a failed scan and cannot be treated as complete.',
    });
  }

  const scannedSourceFiles = scan.files
    .filter((file) => file.classification === 'source')
    .sort((left, right) => compareText(left.relativePath, right.relativePath));
  const detectedByLanguage = new Map<string, number>();
  const selected: SelectedSource[] = scannedSourceFiles.map((file) => {
    const language = languageIdFromDisplayName(file.language);
    detectedByLanguage.set(language, (detectedByLanguage.get(language) ?? 0) + 1);
    const candidates = options.adapters.filter(
      (adapter) =>
        adapter.supportedExtensions.some(
          (extension) => extension === file.extension.toLowerCase(),
        ) &&
        adapter.displayNames.some((displayName) => displayName === file.language) &&
        adapter.detect(file),
    );
    if (candidates.length > 1) {
      addDiagnostic({
        code: 'ADAPTER_AMBIGUOUS',
        severity: 'warning',
        message:
          'More than one registered language adapter claims this file; no parser was selected.',
        language,
        filePath: file.relativePath,
      });
    }
    return { file, adapter: candidates.length === 1 ? (candidates[0] ?? null) : null, language };
  });
  const boundedSelection = selected.slice(0, IR_LIMITS.maxFiles);
  if (selected.length > IR_LIMITS.maxFiles) {
    addDiagnostic({
      code: 'RESULT_LIMIT_REACHED',
      severity: 'warning',
      message: `Only the first ${IR_LIMITS.maxFiles} source files were selected for language analysis; remaining inventory files are counted as skipped in coverage.`,
    });
  }
  const states = new Map<string, FileState>();
  for (const source of boundedSelection) {
    const state: FileState = {
      selected: source,
      status: source.adapter === null ? 'unsupported' : 'skipped',
    };
    if (source.adapter === null) {
      state.diagnostic = {
        code: 'LANGUAGE_UNSUPPORTED',
        severity: 'info',
        message:
          'The source file was inventoried, but no registered parser supports its language and extension.',
        language: source.language,
        filePath: source.file.relativePath,
      };
      addDiagnostic(state.diagnostic);
    }
    states.set(source.file.relativePath, state);
  }

  const manifestContents = await readManifestContents(
    scan.files,
    options.fileSystem,
    signal,
    addDiagnostic,
  );
  const workItems =
    scan.status === 'failed'
      ? []
      : [...states.values()].filter((state) => state.selected.adapter !== null);
  const parsedByPath = new Map<string, ParsedFileAnalysis>();
  let totalSourceBytes = 0;
  let filesProcessed = 0;
  let nextIndex = 0;
  const concurrency = Math.max(
    1,
    Math.min(
      STATIC_ANALYSIS_LIMITS.concurrency,
      Math.floor(options.maxConcurrency ?? STATIC_ANALYSIS_LIMITS.concurrency),
    ),
  );

  const parseWorker = async (): Promise<void> => {
    while (!signal.aborted) {
      const index = nextIndex;
      nextIndex += 1;
      const state = workItems[index];
      if (state === undefined) return;
      const { file, adapter } = state.selected;
      if (adapter === null) continue;
      reportProgress({
        filesTotal: scannedSourceFiles.length,
        filesProcessed,
        currentPath: file.relativePath,
      });
      if (file.sizeBytes > STATIC_ANALYSIS_LIMITS.maxFileBytes) {
        state.status = 'skipped';
        state.diagnostic = {
          code: 'FILE_TOO_LARGE',
          severity: 'warning',
          message: `The source file exceeds the ${STATIC_ANALYSIS_LIMITS.maxFileBytes}-byte analysis limit.`,
          language: state.selected.language,
          filePath: file.relativePath,
        };
        addDiagnostic(state.diagnostic);
        filesProcessed += 1;
        continue;
      }
      if (totalSourceBytes + file.sizeBytes > STATIC_ANALYSIS_LIMITS.maxTotalSourceBytes) {
        state.status = 'skipped';
        state.diagnostic = {
          code: 'RESULT_LIMIT_REACHED',
          severity: 'warning',
          message: 'The total source-byte limit was reached; the file was not parsed.',
          language: state.selected.language,
          filePath: file.relativePath,
        };
        addDiagnostic(state.diagnostic);
        filesProcessed += 1;
        continue;
      }
      totalSourceBytes += file.sizeBytes;
      const parserContextBase: Omit<LanguageAdapterSourceContext, 'sourceText'> = {
        filePath: file.relativePath,
        language: state.selected.language,
        signal,
      };
      let parseTree: unknown;
      try {
        const sourceText = await options.fileSystem.readTextFile(file.relativePath, file.sizeBytes);
        if (signal.aborted) {
          state.status = 'skipped';
          return;
        }
        if (sourceText === null || utf8ByteLength(sourceText, file.sizeBytes) > file.sizeBytes) {
          state.status = 'failed';
          state.diagnostic = {
            code: 'FILE_READ_FAILED',
            severity: 'error',
            message:
              'RepoLens could not read the discovered source file within its recorded scan-time size.',
            language: state.selected.language,
            filePath: file.relativePath,
          };
          addDiagnostic(state.diagnostic);
        } else {
          const parserContext: LanguageAdapterSourceContext = { ...parserContextBase, sourceText };
          parseTree = await adapter.parse(parserContext);
          if (signal.aborted) {
            state.status = 'skipped';
            return;
          }
          const symbols = adapter.extractSymbols(parseTree, parserContext);
          const imports = adapter.extractImports(parseTree, parserContext);
          const exports = adapter.extractExports(parseTree, parserContext);
          const relationships = adapter.extractRelationships(parseTree, parserContext);
          const parserDiagnostics = adapter.getDiagnostics?.(parseTree, parserContext) ?? [];
          const fileDiagnostics = parserDiagnostics.map((diagnostic) =>
            toIRDiagnostic(diagnostic, state.selected.language, file.relativePath),
          );
          const partial = parserDiagnostics.some(
            (diagnostic) =>
              diagnostic.severity === 'error' ||
              diagnostic.code === 'SYNTAX_ERROR' ||
              diagnostic.code === 'PARSE_ERROR',
          );
          parsedByPath.set(file.relativePath, {
            file,
            adapter,
            language: state.selected.language,
            symbols,
            imports,
            exports,
            relationships,
            diagnostics: fileDiagnostics,
            partial,
          });
          state.status = partial ? 'partial' : 'analyzed';
          for (const diagnostic of fileDiagnostics) addDiagnostic(diagnostic);
        }
      } catch {
        state.status = signal.aborted ? 'skipped' : 'failed';
        if (!signal.aborted) {
          state.diagnostic = {
            code: 'PARSER_FAILED',
            severity: 'error',
            message:
              'The registered language adapter could not parse or normalize this source file.',
            language: state.selected.language,
            filePath: file.relativePath,
          };
          addDiagnostic(state.diagnostic);
        }
      } finally {
        if (parseTree !== undefined) {
          try {
            adapter.disposeParseTree?.(parseTree);
          } catch {
            // Adapter cleanup cannot hide the source-file status or stop the remaining analysis.
          }
        }
        filesProcessed += 1;
        if (filesProcessed % 8 === 0 || filesProcessed === workItems.length) {
          try {
            await options.fileSystem.yieldToEventLoop?.();
          } catch {
            // Yielding is an optimization; a host scheduler failure must not fail analysis.
          }
        }
        reportProgress({
          filesTotal: scannedSourceFiles.length,
          filesProcessed,
          currentPath: file.relativePath,
        });
      }
    }
  };

  await Promise.all(
    Array.from({ length: Math.min(concurrency, Math.max(1, workItems.length)) }, () =>
      parseWorker(),
    ),
  );
  if (signal.aborted) {
    for (const state of workItems) {
      if (state.status === 'skipped') continue;
      if (!parsedByPath.has(state.selected.file.relativePath)) state.status = 'skipped';
    }
  }

  const sourceFiles: AnalysisSourceFileIR[] = [];
  const symbols: AnalysisSymbolIR[] = [];
  const relationships: AnalysisRelationshipIR[] = [];
  for (const state of states.values()) {
    const file = state.selected.file;
    const parser = state.selected.adapter;
    sourceFiles.push({
      id: sourceFileId(file.relativePath),
      projectRelativePath: file.relativePath,
      language: state.selected.language,
      extension: file.extension.toLowerCase(),
      fileType: sourceFileType(file),
      ...(parser === null
        ? {}
        : { parserName: parser.parserName, parserVersion: parser.parserVersion }),
      analysisStatus: state.status,
      ...(parser === null ? {} : { analysisMode: 'syntax' as const }),
    });
  }

  let resultLimited = selected.length > IR_LIMITS.maxFiles;
  const emittedSymbolIdsByPathAndKey = new Map<string, string>();
  const parsedEntries = [...parsedByPath.values()].sort((left, right) =>
    compareText(left.file.relativePath, right.file.relativePath),
  );
  for (const entry of parsedEntries) {
    const allSymbolIdsByKey = new Map<string, string>();
    for (const symbol of entry.symbols) {
      allSymbolIdsByKey.set(symbol.key, symbolIrId(entry.file.relativePath, symbol.key));
    }
    const exportedKeys = new Set(
      entry.exports.flatMap((item) =>
        item.localSymbolKey === undefined ? [] : [item.localSymbolKey],
      ),
    );
    for (const symbol of entry.symbols) {
      if (symbols.length >= IR_LIMITS.maxSymbols) {
        resultLimited = true;
        continue;
      }
      const id =
        allSymbolIdsByKey.get(symbol.key) ?? symbolIrId(entry.file.relativePath, symbol.key);
      const parentKey = symbol.parentKey;
      const parentSymbolId =
        parentKey === undefined
          ? undefined
          : emittedSymbolIdsByPathAndKey.get(`${entry.file.relativePath}\0${parentKey}`);
      const metadata = safeMetadata(symbol.metadata);
      symbols.push({
        id,
        name: symbol.name.slice(0, 512) || '<anonymous>',
        ...(symbol.qualifiedName === undefined
          ? {}
          : { qualifiedName: symbol.qualifiedName.slice(0, 2048) }),
        kind: symbol.kind.slice(0, 128),
        language: entry.language,
        sourceFileId: sourceFileId(entry.file.relativePath),
        startLine: symbol.location.startLine,
        startColumn: symbol.location.startColumn,
        endLine: symbol.location.endLine,
        endColumn: symbol.location.endColumn,
        ...(parentSymbolId === undefined ? {} : { parentSymbolId }),
        exported:
          exportedKeys.has(symbol.key) || symbol.exported === true
            ? true
            : symbol.exported === false
              ? false
              : null,
        visibility: symbol.visibility,
        ...(metadata === undefined ? {} : { metadata }),
      });
      emittedSymbolIdsByPathAndKey.set(`${entry.file.relativePath}\0${symbol.key}`, id);
      if (relationships.length >= IR_LIMITS.maxRelationships) {
        resultLimited = true;
      } else {
        relationships.push({
          id: relationshipId('contains', entry.file.relativePath, symbol.key),
          sourceId: parentSymbolId ?? sourceFileId(entry.file.relativePath),
          targetId: id,
          relationshipType: 'CONTAINS',
          language: entry.language,
          sourceLocation: symbol.location,
          evidence: [`${entry.adapter.parserName}:declaration`],
          confidence: 1,
          resolutionStatus: 'resolved-local',
          metadata: { nativeKind: symbol.kind },
        });
      }
    }

    for (const item of entry.relationships) {
      const sourceId = emittedSymbolIdsByPathAndKey.get(
        `${entry.file.relativePath}\0${item.sourceSymbolKey}`,
      );
      const targetId =
        item.targetSymbolKey === undefined
          ? undefined
          : emittedSymbolIdsByPathAndKey.get(`${entry.file.relativePath}\0${item.targetSymbolKey}`);
      if (sourceId === undefined || (item.targetSymbolKey !== undefined && targetId === undefined))
        continue;
      if (relationships.length >= IR_LIMITS.maxRelationships) {
        resultLimited = true;
        continue;
      }
      const metadata = safeMetadata(item.metadata);
      relationships.push({
        id: relationshipId(entry.file.relativePath, item.key),
        sourceId,
        ...(targetId === undefined ? {} : { targetId }),
        relationshipType: item.relationshipType,
        language: entry.language,
        sourceLocation: item.location,
        evidence: item.evidence.slice(0, 16),
        confidence: item.confidence,
        resolutionStatus: item.resolutionStatus,
        ...(metadata === undefined ? {} : { metadata }),
      });
    }
  }

  const manifestMap = new Map(manifestContents);
  const scannedSourcePathSet = new Set(scannedSourceFiles.map((file) => file.relativePath));
  const includedSourcePathSet = new Set(boundedSelection.map((item) => item.file.relativePath));
  const resolvedByFileAndImport = new Map<string, LanguageDependencyResolution>();
  for (const entry of parsedEntries) {
    let resolutions: readonly LanguageDependencyResolution[];
    try {
      resolutions = await entry.adapter.resolveDependencies(entry.imports, {
        sourceFile: entry.file,
        scannedSourceFiles,
        manifestContents: manifestMap,
      });
    } catch {
      resolutions = entry.imports.map((item) => ({
        importKey: item.key,
        status: 'unsupported' as const,
        reason: 'The language adapter resolver failed; RepoLens did not guess a target.',
      }));
    }
    const resolutionByKey = new Map(
      resolutions.map((resolution) => [resolution.importKey, resolution]),
    );
    for (const item of entry.imports) {
      const adapterResolution = resolutionByKey.get(item.key) ?? {
        importKey: item.key,
        status: 'unsupported' as const,
        reason: 'The language adapter did not return a resolution result for this import.',
      };
      let resolution = adapterResolution;
      if (resolution.status === 'resolved-local') {
        if (
          resolution.targetPath === undefined ||
          !scannedSourcePathSet.has(resolution.targetPath)
        ) {
          resolution = {
            importKey: item.key,
            status: 'unresolved',
            reason:
              'The adapter returned a local target that is not present in the validated scan inventory.',
          };
        } else if (!includedSourcePathSet.has(resolution.targetPath)) {
          resolution = {
            importKey: item.key,
            status: 'unresolved',
            reason:
              'The local target was omitted by the bounded source-file limit and cannot be linked in this IR.',
          };
        }
      }
      resolvedByFileAndImport.set(`${entry.file.relativePath}\0${item.key}`, resolution);
      const targetPath = resolution.targetPath;
      const targetId = targetPath === undefined ? undefined : sourceFileId(targetPath);
      const resolutionStatus: AnalysisResolutionStatus =
        item.dynamic && resolution.status === 'unresolved' ? 'dynamic' : resolution.status;
      if (relationships.length >= IR_LIMITS.maxRelationships) {
        resultLimited = true;
        continue;
      }
      const importMetadata = safeMetadata({
        ...(safeMetadata(item.metadata) ?? {}),
        ...(safeMetadata(resolution.metadata) ?? {}),
        specifier: item.specifier,
        importKind: item.kind,
        ...(item.dynamic ? { dynamicSyntax: true } : {}),
        ...(resolution.packageName === undefined ? {} : { packageName: resolution.packageName }),
        ...(resolution.reason === undefined ? {} : { reason: resolution.reason }),
      });
      relationships.push({
        id: relationshipId('import', entry.file.relativePath, item.key),
        sourceId: sourceFileId(entry.file.relativePath),
        ...(targetId === undefined ? {} : { targetId }),
        relationshipType: 'IMPORTS',
        language: entry.language,
        sourceLocation: item.location,
        evidence: (
          resolution.evidence ?? [
            `${entry.adapter.parserName}:${item.kind}`,
            `specifier=${item.specifier}`,
          ]
        ).slice(0, 16),
        confidence:
          resolution.status === 'resolved-local'
            ? 1
            : resolution.status === 'resolved-external'
              ? 0.9
              : 0.5,
        resolutionStatus,
        ...(importMetadata === undefined ? {} : { metadata: importMetadata }),
      });
    }
    for (const item of entry.exports) {
      const localSymbolId =
        item.localSymbolKey === undefined
          ? undefined
          : emittedSymbolIdsByPathAndKey.get(`${entry.file.relativePath}\0${item.localSymbolKey}`);
      const sourceImport =
        item.sourceSpecifier === undefined
          ? undefined
          : entry.imports.find((candidate) => candidate.specifier === item.sourceSpecifier);
      const sourceResolution =
        sourceImport === undefined
          ? undefined
          : resolvedByFileAndImport.get(`${entry.file.relativePath}\0${sourceImport.key}`);
      const reExportTarget =
        sourceResolution?.status === 'resolved-local' ? sourceResolution.targetPath : undefined;
      const targetId =
        localSymbolId ?? (reExportTarget === undefined ? undefined : sourceFileId(reExportTarget));
      const status: AnalysisResolutionStatus =
        targetId !== undefined
          ? 'resolved-local'
          : item.sourceSpecifier === undefined
            ? 'unsupported'
            : sourceResolution?.status === 'resolved-external'
              ? 'resolved-external'
              : 'unresolved';
      if (relationships.length >= IR_LIMITS.maxRelationships) {
        resultLimited = true;
        continue;
      }
      const exportMetadata = safeMetadata({
        ...(safeMetadata(item.metadata) ?? {}),
        name: item.name,
        ...(item.sourceSpecifier === undefined ? {} : { sourceSpecifier: item.sourceSpecifier }),
      });
      relationships.push({
        id: relationshipId('export', entry.file.relativePath, item.key),
        sourceId: sourceFileId(entry.file.relativePath),
        ...(targetId === undefined ? {} : { targetId }),
        relationshipType: 'EXPORTS',
        language: entry.language,
        sourceLocation: item.location,
        evidence: [`${entry.adapter.parserName}:export`, `name=${item.name}`],
        confidence: targetId === undefined ? 0.5 : 1,
        resolutionStatus: status,
        ...(exportMetadata === undefined ? {} : { metadata: exportMetadata }),
      });
    }
  }

  if (resultLimited) {
    addDiagnostic({
      code: 'RESULT_LIMIT_REACHED',
      severity: 'warning',
      message:
        'The analysis IR reached a file, symbol, or relationship limit; omitted records are not represented.',
    });
  }

  const capabilitiesByLanguage = new Map<string, readonly AnalysisCapability[]>();
  for (const item of boundedSelection) {
    if (item.adapter !== null && !capabilitiesByLanguage.has(item.language)) {
      capabilitiesByLanguage.set(item.language, item.adapter.getCapabilities());
    }
  }
  const allLanguages = [
    ...new Set([...detectedByLanguage.keys(), ...capabilitiesByLanguage.keys()]),
  ].sort(compareText);
  const coverage = allLanguages.map((language) => {
    const languageFiles = sourceFiles.filter((file) => file.language === language);
    const capabilityRows = capabilitiesByLanguage.get(language) ?? unsupportedCapabilities();
    const languageRelationships = relationships.filter(
      (relationship) => relationship.language === language,
    );
    const imports = languageRelationships.filter(
      (relationship) => relationship.relationshipType === 'IMPORTS',
    );
    const detectedCount = detectedByLanguage.get(language) ?? 0;
    return {
      language,
      detectedFiles: detectedCount,
      parsedFiles: languageFiles.filter(
        (file) => file.analysisStatus === 'analyzed' || file.analysisStatus === 'partial',
      ).length,
      failedFiles: languageFiles.filter((file) => file.analysisStatus === 'failed').length,
      unsupportedFiles: languageFiles.filter((file) => file.analysisStatus === 'unsupported')
        .length,
      skippedFiles:
        languageFiles.filter((file) => file.analysisStatus === 'skipped').length +
        Math.max(0, detectedCount - languageFiles.length),
      symbols: symbols.filter((symbol) => symbol.language === language).length,
      resolvedLocalImports: imports.filter(
        (relationship) => relationship.resolutionStatus === 'resolved-local',
      ).length,
      resolvedExternalImports: imports.filter(
        (relationship) => relationship.resolutionStatus === 'resolved-external',
      ).length,
      unresolvedImports: imports.filter(
        (relationship) => relationship.resolutionStatus === 'unresolved',
      ).length,
      dynamicImports: imports.filter((relationship) => relationship.resolutionStatus === 'dynamic')
        .length,
      extractedRelationships: languageRelationships.length,
      capabilities: capabilityRows,
    } satisfies LanguageAnalysisCoverage;
  });
  const hasFailures = sourceFiles.some(
    (file) =>
      file.analysisStatus === 'failed' ||
      file.analysisStatus === 'skipped' ||
      file.analysisStatus === 'unsupported',
  );
  const status = signal.aborted
    ? 'cancelled'
    : scan.status === 'failed'
      ? 'failed'
      : scan.status === 'cancelled' ||
          hasFailures ||
          resultLimited ||
          sourceFiles.some((file) => file.analysisStatus === 'partial')
        ? 'partial'
        : 'completed';
  const completedAt = now();

  return analysisIRSchema.parse({
    schemaVersion: ANALYSIS_IR_SCHEMA_VERSION,
    analysisId: options.analysisId,
    scanId: scan.id,
    projectId: scan.projectId,
    status,
    startedAt: startedAt.toISOString(),
    completedAt: completedAt.toISOString(),
    durationMs: Math.max(0, completedAt.getTime() - startedAt.getTime()),
    sourceFiles,
    symbols,
    relationships,
    coverage,
    diagnostics,
  });
}

const NEVER_CANCELLED = Object.freeze({ aborted: false });

async function readManifestContents(
  files: readonly ScanFile[],
  fileSystem: AnalyzeScanIROptions['fileSystem'],
  signal: { readonly aborted: boolean },
  addDiagnostic: DiagnosticSink,
): Promise<Map<string, string>> {
  const allManifestFiles = files
    .filter((file) => file.classification === 'package-manifest')
    .sort((left, right) => compareText(left.relativePath, right.relativePath));
  const manifestFiles = allManifestFiles.slice(0, IR_LIMITS.maxManifestFiles);
  const contents = new Map<string, string>();
  let totalBytes = 0;
  for (const file of manifestFiles) {
    if (signal.aborted) break;
    if (
      file.sizeBytes > IR_LIMITS.maxManifestFileBytes ||
      totalBytes + file.sizeBytes > IR_LIMITS.maxTotalManifestBytes
    ) {
      continue;
    }
    const text = await fileSystem.readTextFile(file.relativePath, file.sizeBytes);
    if (text === null || utf8ByteLength(text, file.sizeBytes) > file.sizeBytes) continue;
    totalBytes += file.sizeBytes;
    contents.set(file.relativePath, text);
  }
  if (allManifestFiles.length > manifestFiles.length) {
    addDiagnostic({
      code: 'RESULT_LIMIT_REACHED',
      severity: 'warning',
      message: `Only the first ${IR_LIMITS.maxManifestFiles} package manifests were made available to language resolvers.`,
    });
  }
  return contents;
}

function toIRDiagnostic(
  diagnostic: LanguageAdapterDiagnostic,
  language: string,
  filePath: string,
): AnalysisIRDiagnostic {
  return {
    code: diagnostic.code.slice(0, 128),
    severity: diagnostic.severity,
    message: diagnostic.message.slice(0, 2_048),
    language,
    filePath,
    ...(diagnostic.line === undefined ? {} : { line: diagnostic.line }),
    ...(diagnostic.column === undefined ? {} : { column: diagnostic.column }),
  };
}

function sourceFileId(path: string): string {
  return `file:${path}`;
}

function symbolIrId(path: string, key: string): string {
  return `symbol:${stableHash(JSON.stringify([path, key]))}`;
}

function relationshipId(...parts: string[]): string {
  return `relationship:${stableHash(JSON.stringify(parts))}`;
}

function stableHash(value: string): string {
  let hash = 0xcbf29ce484222325n;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= BigInt(value.charCodeAt(index));
    hash = (hash * 0x100000001b3n) & 0xffffffffffffffffn;
  }
  return hash.toString(16).padStart(16, '0');
}

function sourceFileType(file: ScanFile): AnalysisFileType {
  const path = file.relativePath.toLowerCase();
  if (
    path.includes('/test/') ||
    path.includes('/tests/') ||
    /(?:^|[._-])(?:test|spec)(?:[._-]|$)/.test(path) ||
    path.endsWith('_test.go')
  ) {
    return 'test';
  }
  if (['.html', '.htm', '.vue', '.svelte'].includes(file.extension.toLowerCase()))
    return 'template';
  return 'source';
}

function languageIdFromDisplayName(displayName: string | null): string {
  if (displayName === null) return 'unknown';
  const known: Readonly<Record<string, string>> = {
    TypeScript: 'typescript',
    JavaScript: 'javascript',
    'C/C++': 'c-cpp',
    'C++': 'cpp',
    'C#': 'csharp',
    SCSS: 'scss',
    HTML: 'html',
    CSS: 'css',
  };
  const inferred = displayName
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-|-$/g, '');
  return known[displayName] ?? (inferred || 'unknown');
}

function unsupportedCapabilities(): readonly AnalysisCapability[] {
  const capabilities: AnalysisCapability['capability'][] = [
    'syntaxParsing',
    'symbolExtraction',
    'importExtraction',
    'exportExtraction',
    'dependencyResolution',
    'functionCallDiscovery',
    'inheritanceDiscovery',
    'interfaceImplementationDiscovery',
    'frameworkAnalysis',
  ];
  return capabilities.map((capability) => ({
    capability,
    status: 'unsupported',
    evidenceLevel: 'none',
  }));
}

function safeMetadata(
  value: Readonly<Record<string, unknown>> | undefined,
): Readonly<Record<string, JsonMetadataValue>> | undefined {
  if (value === undefined) return undefined;
  try {
    const parsed = JSON.parse(JSON.stringify(value)) as Record<string, unknown>;
    const entries = Object.entries(parsed)
      .filter(([key]) => key.length > 0 && key.length <= 128)
      .slice(0, 64);
    const result: Record<string, JsonMetadataValue> = {};
    for (const [key, item] of entries) {
      if (isJsonType(item, 0)) result[key] = item;
    }
    return result;
  } catch {
    return undefined;
  }
}

function isJsonType(value: unknown, depth: number): value is JsonMetadataValue {
  if (depth > 12) return false;
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return true;
  if (typeof value === 'number') return Number.isFinite(value);
  if (Array.isArray(value)) return value.every((item) => isJsonType(item, depth + 1));
  if (typeof value === 'object') {
    return Object.values(value as Record<string, unknown>).every((item) =>
      isJsonType(item, depth + 1),
    );
  }
  return false;
}

function utf8ByteLength(value: string, maxBytes: number): number {
  let bytes = 0;
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 0x7f) bytes += 1;
    else if (code <= 0x7ff) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff && index + 1 < value.length) {
      const next = value.charCodeAt(index + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        index += 1;
      } else bytes += 3;
    } else bytes += 3;
    if (bytes > maxBytes) return bytes;
  }
  return bytes;
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}
