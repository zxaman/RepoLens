import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { TreeSitterLanguageAdapter } from './tree-sitter-language-adapter.js';
import type { LanguageAdapterSourceContext } from '@repolens/core';

const fixture = (path: string): string =>
  readFileSync(
    fileURLToPath(new URL(`../../../fixtures/analysis-ir/${path}`, import.meta.url)),
    'utf8',
  );

function parseContext(
  filePath: string,
  language: string,
  sourceText: string,
): LanguageAdapterSourceContext {
  return { filePath, language, sourceText };
}

describe('Tree-sitter language adapters', () => {
  it.each([
    ['python', 'src/python/main.py', 'Python', 'python/main.py', 'Child'],
    ['java', 'src/java/Child.java', 'Java', 'java/Child.java', 'Child'],
    ['go', 'src/go/main.go', 'Go', 'go/main.go', 'Worker'],
    ['rust', 'src/rust/src/main.rs', 'Rust', 'rust/src/main.rs', 'Child'],
  ] as const)(
    'parses the independent %s fixture and extracts a syntax-backed symbol',
    async (languageId, filePath, language, fixturePath, symbolName) => {
      const adapter = new TreeSitterLanguageAdapter(languageId);
      const context = parseContext(filePath, language, fixture(fixturePath));
      const parseTree = await adapter.parse(context);
      try {
        const symbols = adapter.extractSymbols(parseTree, context);
        expect(symbols.some((symbol) => symbol.name === symbolName)).toBe(true);
        expect(symbols.every((symbol) => symbol.location.filePath === filePath)).toBe(true);
        expect(adapter.getDiagnostics?.(parseTree, context)).toEqual([]);
        expect(
          adapter.getCapabilities().find((item) => item.capability === 'syntaxParsing'),
        ).toMatchObject({ status: 'supported', evidenceLevel: 'syntax' });
        expect(
          adapter.getCapabilities().find((item) => item.capability === 'functionCallDiscovery'),
        ).toMatchObject({ status: 'unsupported', evidenceLevel: 'none' });
      } finally {
        adapter.disposeParseTree?.(parseTree);
      }
    },
  );

  it('preserves unknown Python and Java export status instead of treating it as false', async () => {
    const python = new TreeSitterLanguageAdapter('python');
    const java = new TreeSitterLanguageAdapter('java');
    const pythonContext = parseContext('src/python/main.py', 'Python', fixture('python/main.py'));
    const javaContext = parseContext('src/java/Child.java', 'Java', fixture('java/Child.java'));
    const pythonTree = await python.parse(pythonContext);
    const javaTree = await java.parse(javaContext);
    try {
      expect(
        python.extractSymbols(pythonTree, pythonContext).find((item) => item.name === 'Child')
          ?.exported,
      ).toBeNull();
      expect(
        java.extractSymbols(javaTree, javaContext).find((item) => item.name === 'Child'),
      ).toMatchObject({ exported: null, visibility: 'public' });
    } finally {
      python.disposeParseTree?.(pythonTree);
      java.disposeParseTree?.(javaTree);
    }
  });

  it('links explicit, unambiguous Java and Rust same-file type declarations only', async () => {
    const java = new TreeSitterLanguageAdapter('java');
    const rust = new TreeSitterLanguageAdapter('rust');
    const javaContext = parseContext('src/java/Child.java', 'Java', fixture('java/Child.java'));
    const rustContext = parseContext('src/rust/src/main.rs', 'Rust', fixture('rust/src/main.rs'));
    const javaTree = await java.parse(javaContext);
    const rustTree = await rust.parse(rustContext);
    try {
      expect(
        java.extractRelationships(javaTree, javaContext).map((item) => item.relationshipType),
      ).toEqual(expect.arrayContaining(['EXTENDS', 'IMPLEMENTS']));
      expect(
        rust.extractRelationships(rustTree, rustContext).map((item) => item.relationshipType),
      ).toContain('IMPLEMENTS');
    } finally {
      java.disposeParseTree?.(javaTree);
      rust.disposeParseTree?.(rustTree);
    }
  });

  it('returns unresolved for Go packages with multiple source files rather than choosing one', async () => {
    const adapter = new TreeSitterLanguageAdapter('go');
    const context = parseContext(
      'src/go/main.go',
      'Go',
      'package main\nimport "example.com/repolens/util"\n',
    );
    const parseTree = await adapter.parse(context);
    try {
      const imports = adapter.extractImports(parseTree, context);
      const resolutions = adapter.resolveDependencies(imports, {
        sourceFile: {
          relativePath: 'src/go/main.go',
          extension: '.go',
          sizeBytes: Buffer.byteLength(context.sourceText),
          modifiedAt: '2026-11-27T00:00:00.000Z',
          classification: 'source',
          language: 'Go',
          hashStatus: 'not-attempted',
        },
        scannedSourceFiles: [
          {
            relativePath: 'src/go/main.go',
            extension: '.go',
            sizeBytes: 32,
            modifiedAt: '2026-11-27T00:00:00.000Z',
            classification: 'source',
            language: 'Go',
            hashStatus: 'not-attempted',
          },
          {
            relativePath: 'src/go/util/util.go',
            extension: '.go',
            sizeBytes: 32,
            modifiedAt: '2026-11-27T00:00:00.000Z',
            classification: 'source',
            language: 'Go',
            hashStatus: 'not-attempted',
          },
          {
            relativePath: 'src/go/util/helpers.go',
            extension: '.go',
            sizeBytes: 32,
            modifiedAt: '2026-11-27T00:00:00.000Z',
            classification: 'source',
            language: 'Go',
            hashStatus: 'not-attempted',
          },
        ],
        manifestContents: new Map([['src/go/go.mod', 'module example.com/repolens\n']]),
      });
      expect(resolutions).toHaveLength(1);
      expect(resolutions[0]).toMatchObject({
        status: 'unresolved',
        reason: expect.stringContaining('multiple source files'),
      });
      expect(resolutions[0]).not.toHaveProperty('targetPath');
    } finally {
      adapter.disposeParseTree?.(parseTree);
    }
  });

  it('classifies declared Go, Rust, Python, and standard-library imports with evidence', async () => {
    const cases = [
      {
        id: 'go' as const,
        context: parseContext(
          'src/go/main.go',
          'Go',
          'package main\nimport "example.com/dep/pkg"\n',
        ),
        manifests: new Map([
          ['src/go/go.mod', 'module example.com/repolens\nrequire example.com/dep v1.2.3\n'],
        ]),
        sourceFiles: ['src/go/main.go'],
        expectedPackage: 'example.com/dep',
      },
      {
        id: 'rust' as const,
        context: parseContext('src/rust/src/main.rs', 'Rust', 'use serde::Serialize;\n'),
        manifests: new Map([['src/rust/Cargo.toml', '[dependencies]\nserde = "1"\n']]),
        sourceFiles: ['src/rust/src/main.rs'],
        expectedPackage: 'serde',
      },
      {
        id: 'python' as const,
        context: parseContext('src/python/main.py', 'Python', 'import requests\nimport os\n'),
        manifests: new Map([['src/python/requirements.txt', 'requests>=2.0\n']]),
        sourceFiles: ['src/python/main.py'],
        expectedPackage: 'requests',
      },
    ];
    for (const item of cases) {
      const adapter = new TreeSitterLanguageAdapter(item.id);
      const tree = await adapter.parse(item.context);
      try {
        const imports = adapter.extractImports(tree, item.context);
        const results = adapter.resolveDependencies(imports, {
          sourceFile: {
            relativePath: item.context.filePath,
            extension: item.context.filePath.slice(item.context.filePath.lastIndexOf('.')),
            sizeBytes: Buffer.byteLength(item.context.sourceText),
            modifiedAt: '2026-11-27T00:00:00.000Z',
            classification: 'source',
            language: item.context.language,
            hashStatus: 'not-attempted',
          },
          scannedSourceFiles: item.sourceFiles.map((relativePath) => ({
            relativePath,
            extension: relativePath.slice(relativePath.lastIndexOf('.')),
            sizeBytes: 32,
            modifiedAt: '2026-11-27T00:00:00.000Z',
            classification: 'source' as const,
            language: item.context.language,
            hashStatus: 'not-attempted' as const,
          })),
          manifestContents: item.manifests,
        });
        expect(
          results.some(
            (result) =>
              result.status === 'resolved-external' && result.packageName === item.expectedPackage,
          ),
        ).toBe(true);
        expect(results.every((result) => result.evidence?.length)).toBe(true);
      } finally {
        adapter.disposeParseTree?.(tree);
      }
    }
  });
});
