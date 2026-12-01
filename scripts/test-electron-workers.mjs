import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { ElectronAnalysisWorkerSession } from '../apps/desktop/dist/electron/services/analysis-worker-session.js';
import { ElectronScanWorkerSession } from '../apps/desktop/dist/electron/services/scan-worker-session.js';
import { buildProjectGraph, projectAnalysisIRToGraphInput } from '@repolens/core';
import { DEFAULT_SCAN_CONFIG } from '@repolens/shared';

const projectId = randomUUID();
const rootPath = await mkdtemp(join(tmpdir(), 'repolens-electron-worker-test-'));
let scanWorker;
let analysisWorker;

try {
  await mkdir(join(rootPath, 'src'), { recursive: true });
  await writeFile(
    join(rootPath, 'src/index.ts'),
    "import { helper } from './helper';\nexport function greet(name: string): string { return helper(name); }\n",
    'utf8',
  );
  await writeFile(
    join(rootPath, 'src/helper.ts'),
    'export const helper = (value: string) => `Hello ${value}`;\n',
    'utf8',
  );
  await writeFile(
    join(rootPath, 'src/greeter.py'),
    'class Greeter:\n    def greet(self, name):\n        return name\n',
    'utf8',
  );
  await writeFile(
    join(rootPath, 'src/Greeter.java'),
    'public class Greeter { public String greet(String name) { return name; } }\n',
    'utf8',
  );
  await writeFile(
    join(rootPath, 'src/greeter.go'),
    'package demo\ntype Greeter struct {}\nfunc (g Greeter) Greet(name string) string { return name }\n',
    'utf8',
  );
  await writeFile(
    join(rootPath, 'src/greeter.rs'),
    'pub struct Greeter;\npub fn greet(name: &str) -> &str { name }\n',
    'utf8',
  );

  const scanId = randomUUID();
  scanWorker = new ElectronScanWorkerSession();
  const scan = await scanWorker.run(
    { scanId, projectId, rootPath, config: DEFAULT_SCAN_CONFIG },
    () => undefined,
  );
  assert.equal(scan.status, 'completed');
  assert.equal(scan.id, scanId);
  assert.equal(scan.files.filter((file) => file.classification === 'source').length, 6);

  analysisWorker = new ElectronAnalysisWorkerSession();
  const analysisPhases = [];
  const analysis = await analysisWorker.run(
    {
      analysisId: randomUUID(),
      projectId,
      scanId: scan.id,
      rootPath,
      scan,
    },
    (progress) => analysisPhases.push(progress.phase),
  );
  assert.equal(analysis.status, 'completed');
  assert.equal(analysis.scanId, scan.id);
  assert.equal(analysis.filesAnalyzed, 2, 'legacy details remain scoped to TypeScript/JavaScript');
  assert.deepEqual([...analysis.analyzedFiles].sort(), ['src/helper.ts', 'src/index.ts']);
  assert.ok(analysis.symbols.some((symbol) => symbol.name === 'greet'));
  assert.ok(
    analysis.dependencies.some(
      (dependency) => dependency.kind === 'local' && dependency.resolvedPath === 'src/helper.ts',
    ),
  );
  assert.ok(analysisPhases.includes('language-analysis'));
  assert.equal(analysis.analysisIR.status, 'completed');
  assert.deepEqual(analysis.analysisIR.coverage.map((coverage) => coverage.language).sort(), [
    'go',
    'java',
    'python',
    'rust',
    'typescript',
  ]);
  for (const [language, symbolName] of [
    ['python', 'Greeter'],
    ['java', 'Greeter'],
    ['go', 'Greeter'],
    ['rust', 'Greeter'],
  ]) {
    assert.ok(
      analysis.analysisIR.symbols.some(
        (symbol) => symbol.language === language && symbol.name === symbolName,
      ),
      `expected ${language} grammar to extract ${symbolName}`,
    );
  }
  assert.equal(
    analysis.analysisIR.diagnostics.some((diagnostic) => diagnostic.code === 'IR_PIPELINE_FAILED'),
    false,
  );
  const graphProjection = projectAnalysisIRToGraphInput(analysis.analysisIR);
  const graph = await buildProjectGraph(graphProjection.analysis, {
    projectName: 'worker-fixture',
  });
  assert.equal(graph.getSummary().metrics.fileCount, 6);
  assert.equal(graph.getSummary().metrics.dependencyEdgeCount, 1);
  assert.deepEqual(graph.findCycles().cycles, []);

  console.log(
    `Electron worker smoke test passed: scan ${scan.id}; legacy analysis covered ${analysis.filesAnalyzed} TypeScript/JavaScript files; IR coverage included ${analysis.analysisIR.coverage.map((coverage) => coverage.language).join(', ')}; graph projection built ${graph.getSummary().metrics.nodeCount} nodes/${graph.getSummary().metrics.edgeCount} edges.`,
  );
} finally {
  await analysisWorker?.terminate();
  await scanWorker?.terminate();
  await rm(rootPath, { recursive: true, force: true });
}
