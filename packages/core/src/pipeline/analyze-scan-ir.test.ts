import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { scanFileSchema, scanResultSchema, type ScanFile, type ScanResult } from '@repolens/shared';
import { createDefaultLanguageAdapterRegistry } from '@repolens/language-support';
import { describe, expect, it } from 'vitest';
import { analyzeScanToIR } from './analyze-scan-ir.js';

const projectId = 'a1b2c3d4-e5f6-47a8-9012-abcdef123456';
const scanId = '92370c1b-8755-4057-ae23-0d885ad4d94b';
const analysisId = '7d707ca0-312b-4a6f-8950-8df3441d973a';
const timestamp = '2026-11-27T00:00:00.000Z';
const fixture = (path: string): string =>
  readFileSync(
    fileURLToPath(new URL(`../../../../fixtures/analysis-ir/${path}`, import.meta.url)),
    'utf8',
  );

type SourceFixture = {
  readonly relativePath: string;
  readonly language: string;
  readonly content: string;
};

const sourceFixtures: readonly SourceFixture[] = [
  {
    relativePath: 'src/typescript/main.ts',
    language: 'TypeScript',
    content: fixture('typescript/main.ts'),
  },
  {
    relativePath: 'src/typescript/helper.ts',
    language: 'TypeScript',
    content: fixture('typescript/helper.ts'),
  },
  {
    relativePath: 'src/javascript/main.js',
    language: 'JavaScript',
    content: fixture('javascript/main.js'),
  },
  {
    relativePath: 'src/javascript/helper.js',
    language: 'JavaScript',
    content: fixture('javascript/helper.js'),
  },
  { relativePath: 'src/python/main.py', language: 'Python', content: fixture('python/main.py') },
  {
    relativePath: 'src/python/helpers.py',
    language: 'Python',
    content: fixture('python/helpers.py'),
  },
  { relativePath: 'src/java/Child.java', language: 'Java', content: fixture('java/Child.java') },
  { relativePath: 'src/go/main.go', language: 'Go', content: fixture('go/main.go') },
  { relativePath: 'src/go/util/util.go', language: 'Go', content: fixture('go/util/util.go') },
  { relativePath: 'src/rust/src/main.rs', language: 'Rust', content: fixture('rust/src/main.rs') },
  {
    relativePath: 'src/rust/src/utility.rs',
    language: 'Rust',
    content: fixture('rust/src/utility.rs'),
  },
  { relativePath: 'src/other/main.rb', language: 'Ruby', content: 'class Example; end\n' },
];

const manifestFixtures = new Map([
  ['src/go/go.mod', 'module example.com/repolens\n\ngo 1.22\n'],
  ['src/rust/Cargo.toml', fixture('rust/Cargo.toml')],
]);

function sourceFile(relativePath: string, language: string, content: string): ScanFile {
  return scanFileSchema.parse({
    relativePath,
    extension: relativePath.slice(relativePath.lastIndexOf('.')),
    sizeBytes: Buffer.byteLength(content),
    modifiedAt: timestamp,
    classification: 'source',
    language,
    hashStatus: 'not-attempted',
  });
}

function packageManifest(relativePath: string, content: string): ScanFile {
  return scanFileSchema.parse({
    relativePath,
    extension: relativePath.slice(relativePath.lastIndexOf('.')),
    sizeBytes: Buffer.byteLength(content),
    modifiedAt: timestamp,
    classification: 'package-manifest',
    language: null,
    hashStatus: 'not-attempted',
  });
}

function makeScan(
  files: readonly ScanFile[],
  status: ScanResult['status'] = 'completed',
): ScanResult {
  return scanResultSchema.parse({
    id: scanId,
    projectId,
    status,
    startedAt: timestamp,
    completedAt: timestamp,
    durationMs: 0,
    directoriesDiscovered: 2,
    filesDiscovered: files.length,
    filesProcessed: files.length,
    sourceFiles: files.filter((file) => file.classification === 'source').length,
    configurationFiles: files.filter((file) => file.classification === 'configuration').length,
    packageManifests: files.filter((file) => file.classification === 'package-manifest').length,
    documentationFiles: 0,
    assetFiles: 0,
    otherFiles: 0,
    ignoredFiles: 0,
    ignoredDirectories: 0,
    sensitiveEntriesExcluded: 0,
    symlinksSkipped: 0,
    bytesHashed: 0,
    languages: [],
    technologies: [],
    warnings: [],
    files,
    errors: [],
  });
}

describe('analyzeScanToIR', () => {
  it('builds one validated mixed-language IR with evidence-backed local and external outcomes', async () => {
    const fileContents = new Map<string, string>();
    const scanFiles = sourceFixtures.map(({ relativePath, language, content }) => {
      fileContents.set(relativePath, content);
      return sourceFile(relativePath, language, content);
    });
    for (const [path, content] of manifestFixtures) {
      fileContents.set(path, content);
      scanFiles.push(packageManifest(path, content));
    }
    const scan = makeScan(scanFiles);
    const now = () => new Date(timestamp);
    const result = await analyzeScanToIR({
      analysisId,
      scan,
      adapters: createDefaultLanguageAdapterRegistry().list(),
      fileSystem: {
        async readTextFile(relativePath, maxBytes) {
          const content = fileContents.get(relativePath);
          return content === undefined || Buffer.byteLength(content) > maxBytes ? null : content;
        },
      },
      now,
    });

    expect(result.status).toBe('partial'); // Ruby was inventoried but has no registered adapter.
    expect(result.sourceFiles).toHaveLength(sourceFixtures.length);
    expect(new Set(result.sourceFiles.map((file) => file.language))).toEqual(
      new Set(['typescript', 'javascript', 'python', 'java', 'go', 'rust', 'ruby']),
    );
    expect(
      result.symbols.some((symbol) => symbol.language === 'python' && symbol.name === 'Child'),
    ).toBe(true);
    expect(
      result.symbols.find((symbol) => symbol.language === 'python' && symbol.name === 'Child')
        ?.exported,
    ).toBeNull();
    expect(
      result.symbols.find((symbol) => symbol.language === 'java' && symbol.name === 'Child')
        ?.exported,
    ).toBeNull();
    expect(
      result.relationships.some((relationship) => relationship.relationshipType === 'EXTENDS'),
    ).toBe(true);
    expect(
      result.relationships.some((relationship) => relationship.relationshipType === 'IMPLEMENTS'),
    ).toBe(true);

    const localImports = result.relationships.filter(
      (relationship) =>
        relationship.relationshipType === 'IMPORTS' &&
        relationship.resolutionStatus === 'resolved-local',
    );
    expect(localImports.length).toBeGreaterThanOrEqual(5);
    expect(localImports.every((relationship) => relationship.targetId !== undefined)).toBe(true);
    expect(
      result.relationships.some(
        (relationship) =>
          relationship.relationshipType === 'IMPORTS' &&
          relationship.resolutionStatus === 'resolved-external',
      ),
    ).toBe(true);
    expect(
      result.relationships.some(
        (relationship) =>
          relationship.relationshipType === 'IMPORTS' &&
          relationship.language === 'rust' &&
          relationship.resolutionStatus === 'resolved-external',
      ),
    ).toBe(true);
    expect(result.coverage.find((entry) => entry.language === 'ruby')).toMatchObject({
      detectedFiles: 1,
      unsupportedFiles: 1,
      parsedFiles: 0,
    });
    expect(
      result.coverage
        .find((entry) => entry.language === 'typescript')
        ?.capabilities.find((capability) => capability.capability === 'syntaxParsing'),
    ).toMatchObject({ status: 'supported', evidenceLevel: 'syntax' });
  });

  it('reports cancellation without parsing additional source files', async () => {
    const content = fixture('python/main.py');
    const file = sourceFile('src/python/main.py', 'Python', content);
    const result = await analyzeScanToIR({
      analysisId,
      scan: makeScan([file]),
      adapters: createDefaultLanguageAdapterRegistry().list(),
      fileSystem: {
        async readTextFile() {
          throw new Error('Cancelled analysis must not read source text.');
        },
      },
      signal: { aborted: true },
      now: () => new Date(timestamp),
    });
    expect(result.status).toBe('cancelled');
    expect(result.sourceFiles[0]?.analysisStatus).toBe('skipped');
    expect(result.symbols).toHaveLength(0);
  });

  it('counts inventory omitted by the source-file result cap as skipped', async () => {
    const unsupportedFiles = Array.from({ length: 10_001 }, (_, index) =>
      sourceFile(
        `src/ruby/file-${String(index).padStart(5, '0')}.rb`,
        'Ruby',
        'class Example; end\\n',
      ),
    );
    const result = await analyzeScanToIR({
      analysisId,
      scan: makeScan(unsupportedFiles),
      adapters: createDefaultLanguageAdapterRegistry().list(),
      fileSystem: {
        async readTextFile() {
          throw new Error('Unsupported, capped source files must not be read.');
        },
      },
      now: () => new Date(timestamp),
    });

    expect(result.status).toBe('partial');
    expect(result.sourceFiles).toHaveLength(10_000);
    expect(result.coverage.find((entry) => entry.language === 'ruby')).toMatchObject({
      detectedFiles: 10_001,
      unsupportedFiles: 10_000,
      skippedFiles: 1,
    });
    expect(
      result.diagnostics.some((diagnostic) => diagnostic.code === 'RESULT_LIMIT_REACHED'),
    ).toBe(true);
  });
});
