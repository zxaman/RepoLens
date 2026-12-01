import { z } from 'zod';
import { analysisResultSchema, analysisStatusSchema } from './analysis.schema.js';

export const ANALYSIS_IR_SCHEMA_VERSION = '1.0.0' as const;

const languageIdSchema = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[a-z][a-z0-9_-]*$/, 'Language IDs are lower-case stable slugs.');
const boundedMetadataSchema = z
  .record(z.string().min(1).max(128), z.json())
  .superRefine((metadata, context) => {
    if (Object.keys(metadata).length > 64) {
      context.addIssue({
        code: 'custom',
        message: 'Language-specific metadata is limited to 64 fields.',
      });
    }
  })
  .readonly();
const safeRelativePathSchema = z
  .string()
  .min(1)
  .max(4096)
  .refine(
    (path) =>
      !path.startsWith('/') &&
      !/^[A-Za-z]:/.test(path) &&
      !path.includes('\\') &&
      ![...path].some((character) => {
        const codePoint = character.codePointAt(0) ?? 0;
        return codePoint <= 0x1f || (codePoint >= 0x7f && codePoint <= 0x9f);
      }) &&
      !path.split('/').some((segment) => segment === '' || segment === '.' || segment === '..'),
    'Expected a normalized project-relative path.',
  );
const irIdSchema = z.string().min(1).max(8192);

export const analysisFileTypeSchema = z.enum([
  'source',
  'test',
  'template',
  'configuration',
  'manifest',
  'other',
]);
export const analysisFileStatusSchema = z.enum([
  'analyzed',
  'partial',
  'failed',
  'unsupported',
  'skipped',
]);
export const analysisVisibilitySchema = z.enum([
  'public',
  'protected',
  'private',
  'internal',
  'package',
  'unknown',
]);
export const analysisRelationshipTypeSchema = z.enum([
  'CONTAINS',
  'IMPORTS',
  'EXPORTS',
  'CALLS',
  'EXTENDS',
  'IMPLEMENTS',
  'REFERENCES',
  'DEFINES',
  'USES',
  'API_CALL',
  'ROUTES_TO',
  'READS_DATA',
  'WRITES_DATA',
  'USES_MODEL',
]);
export const analysisResolutionStatusSchema = z.enum([
  'resolved-local',
  'resolved-external',
  'unresolved',
  'dynamic',
  'unsupported',
]);
export const analysisCapabilityNameSchema = z.enum([
  'syntaxParsing',
  'symbolExtraction',
  'importExtraction',
  'exportExtraction',
  'dependencyResolution',
  'functionCallDiscovery',
  'inheritanceDiscovery',
  'interfaceImplementationDiscovery',
  'frameworkAnalysis',
]);
export const analysisCapabilityStatusSchema = z.enum(['supported', 'partial', 'unsupported']);
export const analysisEvidenceLevelSchema = z.enum(['syntax', 'semantic', 'manifest', 'none']);

export const analysisSourceLocationSchema = z
  .object({
    filePath: safeRelativePathSchema,
    startLine: z.number().int().positive(),
    startColumn: z.number().int().positive(),
    endLine: z.number().int().positive(),
    endColumn: z.number().int().positive(),
  })
  .strict()
  .superRefine((location, context) => {
    if (
      location.endLine < location.startLine ||
      (location.endLine === location.startLine && location.endColumn < location.startColumn)
    ) {
      context.addIssue({
        code: 'custom',
        path: ['endLine'],
        message: 'A source-location end must not precede its start.',
      });
    }
  });

export const analysisSourceFileIRSchema = z
  .object({
    id: irIdSchema,
    projectRelativePath: safeRelativePathSchema,
    language: languageIdSchema,
    extension: z.string().max(32),
    fileType: analysisFileTypeSchema,
    moduleId: irIdSchema.optional(),
    parserName: z.string().min(1).max(128).optional(),
    parserVersion: z.string().min(1).max(64).optional(),
    analysisStatus: analysisFileStatusSchema,
    analysisMode: z.enum(['syntax', 'semantic']).optional(),
    metadata: boundedMetadataSchema.optional(),
  })
  .strict()
  .superRefine((file, context) => {
    if (file.id !== `file:${file.projectRelativePath}`) {
      context.addIssue({
        code: 'custom',
        path: ['id'],
        message: 'Source-file IR IDs must be derived from normalized project-relative paths.',
      });
    }
    if (
      file.analysisStatus === 'analyzed' ||
      file.analysisStatus === 'partial' ||
      file.analysisStatus === 'failed'
    ) {
      if (file.parserName === undefined || file.parserVersion === undefined) {
        context.addIssue({
          code: 'custom',
          path: ['parserName'],
          message: 'Parsed or failed files must identify the parser and its version.',
        });
      }
    }
  });

export const analysisSymbolIRSchema = z
  .object({
    id: irIdSchema,
    name: z.string().min(1).max(512),
    qualifiedName: z.string().min(1).max(2048).optional(),
    kind: z.string().min(1).max(128),
    language: languageIdSchema,
    sourceFileId: irIdSchema,
    startLine: z.number().int().positive(),
    startColumn: z.number().int().positive(),
    endLine: z.number().int().positive(),
    endColumn: z.number().int().positive(),
    parentSymbolId: irIdSchema.optional(),
    exported: z.boolean().nullable(),
    visibility: analysisVisibilitySchema,
    metadata: boundedMetadataSchema.optional(),
  })
  .strict()
  .superRefine((symbol, context) => {
    if (
      symbol.endLine < symbol.startLine ||
      (symbol.endLine === symbol.startLine && symbol.endColumn < symbol.startColumn)
    ) {
      context.addIssue({
        code: 'custom',
        path: ['endLine'],
        message: 'A symbol source range must have a non-negative length.',
      });
    }
  });

export const analysisRelationshipIRSchema = z
  .object({
    id: irIdSchema,
    sourceId: irIdSchema,
    targetId: irIdSchema.optional(),
    relationshipType: analysisRelationshipTypeSchema,
    language: languageIdSchema,
    sourceLocation: analysisSourceLocationSchema.optional(),
    evidence: z.array(z.string().min(1).max(1024)).max(16).readonly(),
    confidence: z.number().min(0).max(1),
    resolutionStatus: analysisResolutionStatusSchema,
    metadata: boundedMetadataSchema.optional(),
  })
  .strict()
  .superRefine((relationship, context) => {
    if (relationship.targetId === undefined && relationship.resolutionStatus === 'resolved-local') {
      context.addIssue({
        code: 'custom',
        path: ['targetId'],
        message: 'A resolved local relationship must reference its target record.',
      });
    }
    if (relationship.targetId !== undefined && relationship.resolutionStatus !== 'resolved-local') {
      context.addIssue({
        code: 'custom',
        path: ['targetId'],
        message: 'Only a resolved-local relationship can point at an in-repository record.',
      });
    }
  });

export const analysisCapabilitySchema = z
  .object({
    capability: analysisCapabilityNameSchema,
    status: analysisCapabilityStatusSchema,
    evidenceLevel: analysisEvidenceLevelSchema,
    note: z.string().max(512).optional(),
  })
  .strict();

export const languageAnalysisCoverageSchema = z
  .object({
    language: languageIdSchema,
    detectedFiles: z.number().int().nonnegative(),
    parsedFiles: z.number().int().nonnegative(),
    failedFiles: z.number().int().nonnegative(),
    unsupportedFiles: z.number().int().nonnegative(),
    skippedFiles: z.number().int().nonnegative(),
    symbols: z.number().int().nonnegative(),
    resolvedLocalImports: z.number().int().nonnegative(),
    resolvedExternalImports: z.number().int().nonnegative(),
    unresolvedImports: z.number().int().nonnegative(),
    dynamicImports: z.number().int().nonnegative(),
    extractedRelationships: z.number().int().nonnegative(),
    capabilities: z.array(analysisCapabilitySchema).max(32).readonly(),
  })
  .strict()
  .superRefine((coverage, context) => {
    if (
      coverage.parsedFiles +
        coverage.failedFiles +
        coverage.unsupportedFiles +
        coverage.skippedFiles >
      coverage.detectedFiles
    ) {
      context.addIssue({
        code: 'custom',
        path: ['parsedFiles'],
        message: 'Per-language file-status counts cannot exceed detected files.',
      });
    }
    if (
      new Set(coverage.capabilities.map((entry) => entry.capability)).size !==
      coverage.capabilities.length
    ) {
      context.addIssue({
        code: 'custom',
        path: ['capabilities'],
        message: 'A capability can appear only once for each language.',
      });
    }
  });

export const analysisIRDiagnosticSchema = z
  .object({
    code: z.string().min(1).max(80),
    severity: z.enum(['info', 'warning', 'error']),
    message: z.string().min(1).max(1024),
    language: languageIdSchema.optional(),
    filePath: safeRelativePathSchema.optional(),
    line: z.number().int().positive().optional(),
    column: z.number().int().positive().optional(),
  })
  .strict();

export const analysisIRSchema = z
  .object({
    schemaVersion: z.literal(ANALYSIS_IR_SCHEMA_VERSION),
    analysisId: z.uuid(),
    scanId: z.uuid(),
    projectId: z.uuid(),
    status: analysisStatusSchema,
    startedAt: z.iso.datetime(),
    completedAt: z.iso.datetime(),
    durationMs: z.number().int().nonnegative(),
    sourceFiles: z.array(analysisSourceFileIRSchema).max(10_000).readonly(),
    symbols: z.array(analysisSymbolIRSchema).max(50_000).readonly(),
    relationships: z.array(analysisRelationshipIRSchema).max(100_000).readonly(),
    coverage: z.array(languageAnalysisCoverageSchema).max(64).readonly(),
    diagnostics: z.array(analysisIRDiagnosticSchema).max(2_000).readonly(),
  })
  .strict()
  .superRefine((analysis, context) => {
    const sourceFiles = new Map(analysis.sourceFiles.map((file) => [file.id, file]));
    const sourceFilePaths = new Set<string>();
    for (const [index, file] of analysis.sourceFiles.entries()) {
      if (sourceFilePaths.has(file.projectRelativePath)) {
        context.addIssue({
          code: 'custom',
          path: ['sourceFiles', index, 'projectRelativePath'],
          message: 'Source-file paths must be unique in one IR document.',
        });
      }
      sourceFilePaths.add(file.projectRelativePath);
    }

    const symbols = new Map(analysis.symbols.map((symbol) => [symbol.id, symbol]));
    const ids = new Set<string>(sourceFiles.keys());
    for (const [index, symbol] of analysis.symbols.entries()) {
      if (ids.has(symbol.id)) {
        context.addIssue({
          code: 'custom',
          path: ['symbols', index, 'id'],
          message: 'IR source-file and symbol IDs must be unique.',
        });
      }
      ids.add(symbol.id);
      const sourceFile = sourceFiles.get(symbol.sourceFileId);
      if (sourceFile === undefined || sourceFile.language !== symbol.language) {
        context.addIssue({
          code: 'custom',
          path: ['symbols', index, 'sourceFileId'],
          message: 'A symbol must reference a source file of the same language.',
        });
      }
      if (symbol.parentSymbolId !== undefined) {
        const parent = symbols.get(symbol.parentSymbolId);
        if (parent === undefined || parent.sourceFileId !== symbol.sourceFileId) {
          context.addIssue({
            code: 'custom',
            path: ['symbols', index, 'parentSymbolId'],
            message: 'A parent symbol must exist in the same source file.',
          });
        }
      }
    }

    const relationshipIds = new Set<string>();
    for (const [index, relationship] of analysis.relationships.entries()) {
      if (relationshipIds.has(relationship.id)) {
        context.addIssue({
          code: 'custom',
          path: ['relationships', index, 'id'],
          message: 'Relationship IDs must be unique within one IR document.',
        });
      }
      relationshipIds.add(relationship.id);
      if (!ids.has(relationship.sourceId)) {
        context.addIssue({
          code: 'custom',
          path: ['relationships', index, 'sourceId'],
          message: 'A relationship source must reference a source-file or symbol record.',
        });
      }
      if (relationship.targetId !== undefined && !ids.has(relationship.targetId)) {
        context.addIssue({
          code: 'custom',
          path: ['relationships', index, 'targetId'],
          message: 'A relationship target must reference a source-file or symbol record.',
        });
      }
      if (
        relationship.sourceLocation !== undefined &&
        sourceFiles.get(relationship.sourceId)?.projectRelativePath !==
          relationship.sourceLocation.filePath &&
        symbols.get(relationship.sourceId) !== undefined &&
        sourceFiles.get(symbols.get(relationship.sourceId)?.sourceFileId ?? '')
          ?.projectRelativePath !== relationship.sourceLocation.filePath
      ) {
        context.addIssue({
          code: 'custom',
          path: ['relationships', index, 'sourceLocation', 'filePath'],
          message: 'Relationship evidence must belong to the source file of its source record.',
        });
      }
    }

    if (
      new Set(analysis.coverage.map((entry) => entry.language)).size !== analysis.coverage.length
    ) {
      context.addIssue({
        code: 'custom',
        path: ['coverage'],
        message: 'Each detected language must have one coverage record.',
      });
    }
  });

/** Worker-only result envelope; the renderer receives only the validated coverage summary. */
export const analysisWorkerResultSchema = analysisResultSchema
  .extend({ analysisIR: analysisIRSchema })
  .strict()
  .superRefine((result, context) => {
    if (
      result.analysisId !== result.analysisIR.analysisId ||
      result.scanId !== result.analysisIR.scanId ||
      result.projectId !== result.analysisIR.projectId
    ) {
      context.addIssue({
        code: 'custom',
        path: ['analysisIR'],
        message:
          'The legacy result and Analysis IR must refer to the same operation, project, and scan.',
      });
    }
  });

/** Renderer-facing legacy result plus adapter coverage/diagnostics, never source contents. */
export const analysisResultWithCoverageSchema = analysisResultSchema
  .extend({
    languageCoverage: z.array(languageAnalysisCoverageSchema).max(64).readonly(),
    languageDiagnostics: z.array(analysisIRDiagnosticSchema).max(2_000).readonly(),
  })
  .strict();

export type AnalysisIR = z.infer<typeof analysisIRSchema>;
export type AnalysisWorkerResult = z.infer<typeof analysisWorkerResultSchema>;
export type AnalysisResultWithCoverage = z.infer<typeof analysisResultWithCoverageSchema>;
export type AnalysisSourceFileIR = z.infer<typeof analysisSourceFileIRSchema>;
export type AnalysisSymbolIR = z.infer<typeof analysisSymbolIRSchema>;
export type AnalysisRelationshipIR = z.infer<typeof analysisRelationshipIRSchema>;
export type AnalysisFileType = z.infer<typeof analysisFileTypeSchema>;
export type AnalysisFileStatus = z.infer<typeof analysisFileStatusSchema>;
export type AnalysisVisibility = z.infer<typeof analysisVisibilitySchema>;
export type AnalysisRelationshipType = z.infer<typeof analysisRelationshipTypeSchema>;
export type AnalysisResolutionStatus = z.infer<typeof analysisResolutionStatusSchema>;
export type AnalysisCapabilityName = z.infer<typeof analysisCapabilityNameSchema>;
export type AnalysisCapability = z.infer<typeof analysisCapabilitySchema>;
export type LanguageAnalysisCoverage = z.infer<typeof languageAnalysisCoverageSchema>;
export type AnalysisIRDiagnostic = z.infer<typeof analysisIRDiagnosticSchema>;
export type AnalysisSourceLocation = z.infer<typeof analysisSourceLocationSchema>;
