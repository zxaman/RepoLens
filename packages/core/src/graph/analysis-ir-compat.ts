import {
  analysisIRSchema,
  analysisExportKindSchema,
  analysisImportBindingSchema,
  analysisImportKindSchema,
  analysisResultSchema,
  analysisSymbolKindSchema,
} from '@repolens/shared';
import type {
  AnalysisIR,
  AnalysisRelationshipType,
  AnalysisResult,
  AnalysisSymbol,
} from '@repolens/shared';

const GRAPH_SUPPORTED_SYMBOL_KINDS = new Set<AnalysisSymbol['kind']>([
  'class',
  'function',
  'method',
  'constructor',
  'accessor',
  'interface',
]);
const GRAPH_REPRESENTABLE_RELATIONSHIPS = new Set<AnalysisRelationshipType>([
  'CONTAINS',
  'IMPORTS',
  'EXPORTS',
]);
const GRAPH_COMPATIBILITY_SYMBOL_KIND_ALIASES = new Map<string, AnalysisSymbol['kind']>([
  ['struct', 'class'],
  ['record', 'class'],
  ['class_definition', 'class'],
  ['class_declaration', 'class'],
  ['interface_declaration', 'interface'],
  ['trait', 'interface'],
  ['method_declaration', 'method'],
  ['constructor_declaration', 'constructor'],
  ['function_definition', 'function'],
  ['function_declaration', 'function'],
  ['function_item', 'function'],
  ['function_signature_item', 'function'],
]);

export interface AnalysisIRGraphProjectionOptions {
  /** Legacy TypeScript resolver output is used only to preserve uniquely matched path aliases. */
  readonly legacyResolutionEvidence?: AnalysisResult;
}

export interface AnalysisIRGraphProjection {
  /** Existing graph-engine input, projected only from IR or validated legacy alias evidence. */
  readonly analysis: AnalysisResult;
  /** Semantic relationship types that the legacy graph schema cannot represent. */
  readonly omittedRelationshipTypes: readonly AnalysisRelationshipType[];
  readonly omittedSymbols: number;
  readonly omittedImports: number;
  readonly omittedExports: number;
}

/**
 * Explicit compatibility boundary from versioned Analysis IR to the current graph schema.
 * The graph currently models files, selected symbols, imports, and exports only. Other IR
 * relationship types are reported rather than silently re-labelled as graph edges. The existing
 * TypeScript resolver may supplement only uniquely matched path-alias resolutions.
 */
export function projectAnalysisIRToGraphInput(
  input: AnalysisIR,
  options: AnalysisIRGraphProjectionOptions = {},
): AnalysisIRGraphProjection {
  const ir = analysisIRSchema.parse(input);
  const legacyResolutionEvidence =
    options.legacyResolutionEvidence === undefined
      ? undefined
      : analysisResultSchema.parse(options.legacyResolutionEvidence);
  if (
    legacyResolutionEvidence !== undefined &&
    (legacyResolutionEvidence.analysisId !== ir.analysisId ||
      legacyResolutionEvidence.projectId !== ir.projectId ||
      legacyResolutionEvidence.scanId !== ir.scanId)
  ) {
    throw new Error('Legacy alias evidence must belong to the same analysis, scan, and project.');
  }
  const sourceFileById = new Map(ir.sourceFiles.map((file) => [file.id, file]));
  const sourcePaths = new Set(ir.sourceFiles.map((file) => file.projectRelativePath));
  const legacyAliasTargets = new Map<string, Set<string>>();
  if (legacyResolutionEvidence !== undefined) {
    const legacyImportsById = new Map(
      legacyResolutionEvidence.imports.map((item) => [item.id, item]),
    );
    for (const dependency of legacyResolutionEvidence.dependencies) {
      if (dependency.kind !== 'alias' || dependency.resolvedPath === undefined) continue;
      const importRecord = legacyImportsById.get(dependency.importId);
      if (
        importRecord === undefined ||
        importRecord.filePath !== dependency.fromPath ||
        importRecord.specifier !== dependency.specifier
      ) {
        continue;
      }
      const key = fileAndSpecifierKey(dependency.fromPath, dependency.specifier);
      const targets = legacyAliasTargets.get(key) ?? new Set<string>();
      targets.add(dependency.resolvedPath);
      legacyAliasTargets.set(key, targets);
    }
  }
  const uniqueLegacyAliasTarget = new Map<string, string>();
  for (const [key, targets] of legacyAliasTargets) {
    if (targets.size !== 1) continue;
    const targetPath = targets.values().next().value;
    if (targetPath !== undefined && sourcePaths.has(targetPath)) {
      uniqueLegacyAliasTarget.set(key, targetPath);
    }
  }
  const sourcePathByRecordId = new Map<string, string>();
  for (const file of ir.sourceFiles) {
    sourcePathByRecordId.set(file.id, file.projectRelativePath);
  }
  const symbolById = new Map(ir.symbols.map((symbol) => [symbol.id, symbol]));
  for (const symbol of ir.symbols) {
    const sourceFile = sourceFileById.get(symbol.sourceFileId);
    if (sourceFile !== undefined) {
      sourcePathByRecordId.set(symbol.id, sourceFile.projectRelativePath);
    }
  }

  const analyzedFiles = ir.sourceFiles
    .filter((file) => file.analysisStatus === 'analyzed' || file.analysisStatus === 'partial')
    .map((file) => file.projectRelativePath)
    .sort(compareText);
  const parsedSourceFileIds = new Set(
    ir.sourceFiles
      .filter((file) => file.analysisStatus === 'analyzed' || file.analysisStatus === 'partial')
      .map((file) => file.id),
  );

  let omittedSymbols = 0;
  const symbols: AnalysisSymbol[] = [];
  for (const symbol of ir.symbols) {
    if (!parsedSourceFileIds.has(symbol.sourceFileId)) {
      omittedSymbols += 1;
      continue;
    }
    const sourceFile = sourceFileById.get(symbol.sourceFileId);
    if (sourceFile === undefined) {
      omittedSymbols += 1;
      continue;
    }
    const kind = graphCompatibilitySymbolKind(symbol.kind);
    const semanticRole = symbol.metadata?.['semanticRole'];
    const graphSemanticRole =
      kind === 'class' && (semanticRole === 'component' || semanticRole === 'service')
        ? semanticRole
        : undefined;
    symbols.push({
      id: symbol.id,
      name: symbol.name,
      kind,
      location: {
        filePath: sourceFile.projectRelativePath,
        startLine: symbol.startLine,
        startColumn: symbol.startColumn,
        endLine: symbol.endLine,
        endColumn: symbol.endColumn,
      },
      ...(symbol.parentSymbolId === undefined ? {} : { parentId: symbol.parentSymbolId }),
      ...(graphSemanticRole === undefined ? {} : { semanticRole: graphSemanticRole }),
      // Unknown export status is conservatively projected as not-asserted, never as exported.
      exported: symbol.exported === true,
    });
  }

  const imports: AnalysisResult['imports'][number][] = [];
  const dependencies: AnalysisResult['dependencies'][number][] = [];
  const importByFileAndSpecifier = new Map<
    string,
    Array<{
      readonly id: string;
      readonly dependency: AnalysisResult['dependencies'][number];
      readonly legacyAliasEvidence: boolean;
    }>
  >();
  let omittedImports = 0;
  for (const relationship of ir.relationships) {
    if (relationship.relationshipType !== 'IMPORTS') continue;
    if (imports.length >= 50_000) {
      omittedImports += 1;
      continue;
    }
    const sourcePath = sourcePathByRecordId.get(relationship.sourceId);
    const specifier = metadataString(relationship.metadata, 'specifier', 4096);
    const location = relationship.sourceLocation;
    if (
      sourcePath === undefined ||
      !sourcePathIsParsed(relationship.sourceId, symbolById, sourceFileById) ||
      specifier === undefined ||
      location === undefined
    ) {
      omittedImports += 1;
      continue;
    }

    const importId = relationship.id;
    const kind = graphCompatibilityImportKind(
      metadataString(relationship.metadata, 'importKind', 128),
      relationship.resolutionStatus,
      metadataBoolean(relationship.metadata, 'isTypeOnly'),
    );
    const isTypeOnly =
      kind === 'type-only' || metadataBoolean(relationship.metadata, 'isTypeOnly') === true;
    const bindingValue = relationship.metadata?.['bindings'];
    const bindings = Array.isArray(bindingValue)
      ? bindingValue.slice(0, 1_000).flatMap((value) => {
          const parsed = analysisImportBindingSchema.safeParse(value);
          return parsed.success ? [parsed.data] : [];
        })
      : [];
    imports.push({
      id: importId,
      filePath: sourcePath,
      specifier,
      kind,
      bindings,
      isTypeOnly,
      location,
    });

    let dependency: AnalysisResult['dependencies'][number];
    const targetPath =
      relationship.targetId === undefined
        ? undefined
        : sourcePathByRecordId.get(relationship.targetId);
    const lookupKey = fileAndSpecifierKey(sourcePath, specifier);
    const legacyAliasTarget = uniqueLegacyAliasTarget.get(lookupKey);
    const packageName = metadataString(relationship.metadata, 'packageName', 512);
    const reason = metadataString(relationship.metadata, 'reason', 512);
    if (
      relationship.resolutionStatus === 'resolved-local' &&
      targetPath !== undefined &&
      sourcePaths.has(targetPath)
    ) {
      dependency = {
        id: importId,
        importId,
        fromPath: sourcePath,
        specifier,
        kind: 'local',
        resolvedPath: targetPath,
      };
    } else if (legacyAliasTarget !== undefined) {
      dependency = {
        id: importId,
        importId,
        fromPath: sourcePath,
        specifier,
        kind: 'alias',
        resolvedPath: legacyAliasTarget,
      };
    } else if (relationship.resolutionStatus === 'resolved-external' && packageName !== undefined) {
      dependency = {
        id: importId,
        importId,
        fromPath: sourcePath,
        specifier,
        kind: 'external-package',
        packageName,
      };
    } else {
      dependency = {
        id: importId,
        importId,
        fromPath: sourcePath,
        specifier,
        kind: 'unresolved',
        reason:
          reason ??
          (relationship.resolutionStatus === 'dynamic'
            ? 'Dynamic import resolution is not represented by the current graph schema.'
            : relationship.resolutionStatus === 'resolved-local'
              ? 'The resolved local target is not available in the validated IR inventory.'
              : relationship.resolutionStatus === 'resolved-external'
                ? 'External resolution did not include a package identifier.'
                : 'The language adapter did not provide a unique local or external resolution.'),
      };
    }
    dependencies.push(dependency);
    const matchingImports = importByFileAndSpecifier.get(lookupKey) ?? [];
    matchingImports.push({
      id: importId,
      dependency,
      legacyAliasEvidence: legacyAliasTarget !== undefined && dependency.kind === 'alias',
    });
    importByFileAndSpecifier.set(lookupKey, matchingImports);
  }

  const exports: AnalysisResult['exports'][number][] = [];
  let omittedExports = 0;
  for (const relationship of ir.relationships) {
    if (relationship.relationshipType !== 'EXPORTS') continue;
    if (exports.length >= 50_000) {
      omittedExports += 1;
      continue;
    }
    const sourcePath = sourcePathByRecordId.get(relationship.sourceId);
    const location = relationship.sourceLocation;
    const name = metadataString(relationship.metadata, 'name', 512);
    if (
      sourcePath === undefined ||
      !sourcePathIsParsed(relationship.sourceId, symbolById, sourceFileById) ||
      location === undefined ||
      name === undefined
    ) {
      omittedExports += 1;
      continue;
    }

    const targetId = relationship.targetId;
    const candidateTarget = targetId === undefined ? undefined : symbolById.get(targetId);
    const targetSymbol =
      candidateTarget !== undefined &&
      sourceFileById.get(candidateTarget.sourceFileId)?.projectRelativePath === sourcePath
        ? candidateTarget
        : undefined;
    const sourceSpecifier = metadataString(relationship.metadata, 'sourceSpecifier', 4096);
    const importEvidence =
      sourceSpecifier === undefined
        ? undefined
        : importByFileAndSpecifier.get(fileAndSpecifierKey(sourcePath, sourceSpecifier));
    const importId = uniqueResolvedLocalImportId(importEvidence, relationship.resolutionStatus);
    const kindCandidate = metadataString(relationship.metadata, 'kind', 128);
    const kind = analysisExportKindSchema.safeParse(kindCandidate);
    exports.push({
      id: relationship.id,
      filePath: sourcePath,
      name,
      kind: kind.success ? kind.data : 'named',
      ...(targetSymbol === undefined ? {} : { localName: targetSymbol.name }),
      ...(sourceSpecifier === undefined ? {} : { source: sourceSpecifier }),
      symbolIds: targetSymbol === undefined ? [] : [targetSymbol.id],
      ...(importId === undefined ? {} : { dependencyId: importId }),
      isTypeOnly: metadataBoolean(relationship.metadata, 'isTypeOnly') === true,
      location,
    });
    // Re-export edges are linked only through a matching, evidence-backed import.
  }

  const omittedRelationshipTypes = [
    ...new Set(
      ir.relationships
        .filter(
          (relationship) => !GRAPH_REPRESENTABLE_RELATIONSHIPS.has(relationship.relationshipType),
        )
        .map((relationship) => relationship.relationshipType),
    ),
  ].sort(compareText);
  const unsupportedSymbolKinds = symbols.filter(
    (symbol) => !GRAPH_SUPPORTED_SYMBOL_KINDS.has(symbol.kind),
  ).length;
  const selectedFileCount = Math.max(
    ir.sourceFiles.length,
    ir.coverage.reduce(
      (total, row) => Math.min(Number.MAX_SAFE_INTEGER, total + row.detectedFiles),
      0,
    ),
  );
  const compatibilityLimited =
    omittedSymbols > 0 ||
    omittedImports > 0 ||
    omittedExports > 0 ||
    omittedRelationshipTypes.length > 0;
  const status = ir.status === 'completed' && compatibilityLimited ? 'partial' : ir.status;
  const analysis = analysisResultSchema.parse({
    analysisId: ir.analysisId,
    scanId: ir.scanId,
    projectId: ir.projectId,
    status,
    startedAt: ir.startedAt,
    completedAt: ir.completedAt,
    durationMs: ir.durationMs,
    filesSelected: selectedFileCount,
    filesAnalyzed: analyzedFiles.length,
    filesSkipped: Math.max(0, selectedFileCount - analyzedFiles.length),
    analyzedFiles,
    symbols,
    imports,
    exports,
    dependencies,
    diagnostics: [],
  });

  return {
    analysis,
    omittedRelationshipTypes,
    omittedSymbols: omittedSymbols + unsupportedSymbolKinds,
    omittedImports,
    omittedExports,
  };
}

function graphCompatibilitySymbolKind(kind: string): AnalysisSymbol['kind'] {
  const normalized = kind.toLowerCase().replace(/[\s-]+/g, '_');
  const alias = GRAPH_COMPATIBILITY_SYMBOL_KIND_ALIASES.get(normalized);
  if (alias !== undefined) return alias;
  const parsed = analysisSymbolKindSchema.safeParse(normalized);
  return parsed.success ? parsed.data : 'type';
}

function graphCompatibilityImportKind(
  kind: string | undefined,
  resolutionStatus: AnalysisIR['relationships'][number]['resolutionStatus'],
  isTypeOnly: boolean | undefined,
): AnalysisResult['imports'][number]['kind'] {
  if (kind !== undefined) {
    const parsed = analysisImportKindSchema.safeParse(kind);
    if (parsed.success) return parsed.data;
  }
  if (isTypeOnly === true) return 'type-only';
  if (resolutionStatus === 'dynamic') return 'dynamic';
  return 'static';
}

function metadataString(
  metadata: AnalysisIR['relationships'][number]['metadata'],
  key: string,
  maxLength: number,
): string | undefined {
  const value = metadata?.[key];
  return typeof value === 'string' && value.length > 0 && value.length <= maxLength
    ? value
    : undefined;
}

function metadataBoolean(
  metadata: AnalysisIR['relationships'][number]['metadata'],
  key: string,
): boolean | undefined {
  const value = metadata?.[key];
  return typeof value === 'boolean' ? value : undefined;
}

function sourcePathIsParsed(
  recordId: string,
  symbolById: ReadonlyMap<string, AnalysisIR['symbols'][number]>,
  sourceFileById: ReadonlyMap<string, AnalysisIR['sourceFiles'][number]>,
): boolean {
  const symbol = symbolById.get(recordId);
  const sourceFile = sourceFileById.get(symbol?.sourceFileId ?? recordId);
  return (
    sourceFile !== undefined &&
    (sourceFile.analysisStatus === 'analyzed' || sourceFile.analysisStatus === 'partial')
  );
}

function uniqueResolvedLocalImportId(
  candidates:
    | readonly {
        readonly id: string;
        readonly dependency: AnalysisResult['dependencies'][number];
        readonly legacyAliasEvidence: boolean;
      }[]
    | undefined,
  exportResolutionStatus: AnalysisIR['relationships'][number]['resolutionStatus'],
): string | undefined {
  if (candidates === undefined || candidates.length === 0) return undefined;
  const firstTarget = candidates[0]?.dependency.resolvedPath;
  if (firstTarget === undefined) return undefined;
  if (
    candidates.some(
      ({ dependency }) =>
        (dependency.kind !== 'local' && dependency.kind !== 'alias') ||
        dependency.resolvedPath !== firstTarget,
    )
  ) {
    return undefined;
  }
  const hasLegacyAliasEvidence = candidates.every(({ legacyAliasEvidence }) => legacyAliasEvidence);
  if (exportResolutionStatus !== 'resolved-local' && !hasLegacyAliasEvidence) return undefined;
  return candidates[0]?.id;
}

function fileAndSpecifierKey(filePath: string, specifier: string): string {
  return `${filePath}\0${specifier}`;
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}
