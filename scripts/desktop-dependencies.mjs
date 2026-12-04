import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';

const REQUIRED_DESKTOP_PACKAGES = [
  'cytoscape',
  'cytoscape-fcose',
  'better-sqlite3',
  'drizzle-orm/better-sqlite3',
  '@vscode/tree-sitter-wasm',
];
const REQUIRED_TREE_SITTER_GRAMMARS = ['python', 'java', 'go', 'rust'];

/** Fail early with an actionable message when renderer or language-parser assets are missing. */
export function verifyDesktopDependencies(resolvePackage, fileExists = existsSync) {
  const resolvedPackages = new Map();
  const missingPackages = [];
  for (const packageName of REQUIRED_DESKTOP_PACKAGES) {
    try {
      resolvedPackages.set(packageName, resolvePackage(packageName));
    } catch {
      missingPackages.push(packageName);
    }
  }

  if (missingPackages.length > 0) {
    const packageList = missingPackages.map((packageName) => `"${packageName}"`).join(', ');
    throw new Error(
      `The desktop dependencies ${packageList} are missing from node_modules. Run ` +
        '`npm ci` from the repository root after pulling dependency updates, then retry `npm run dev:desktop`.',
    );
  }

  const treeSitterEntry = resolvedPackages.get('@vscode/tree-sitter-wasm');
  const wasmDirectory = dirname(treeSitterEntry);
  const missingGrammars = REQUIRED_TREE_SITTER_GRAMMARS.filter(
    (grammar) => !fileExists(join(wasmDirectory, `tree-sitter-${grammar}.wasm`)),
  );
  if (missingGrammars.length > 0) {
    const grammarList = missingGrammars.map((grammar) => `"${grammar}"`).join(', ');
    throw new Error(
      `The desktop Tree-sitter WASM grammars ${grammarList} are missing from ` +
        '"@vscode/tree-sitter-wasm/wasm". Reinstall dependencies with `npm ci` before `npm run dev:desktop`.',
    );
  }
}
