import { describe, expect, it, vi } from 'vitest';
import { verifyDesktopDependencies } from './desktop-dependencies.mjs';

describe('desktop development dependencies', () => {
  it('resolves graph dependencies and the required Tree-sitter grammar assets', () => {
    const resolvePackage = vi.fn((packageName: string) =>
      packageName === '@vscode/tree-sitter-wasm'
        ? '/node_modules/@vscode/tree-sitter-wasm/wasm/tree-sitter.js'
        : `/node_modules/${packageName}`,
    );
    const fileExists = vi.fn(() => true);

    expect(() => verifyDesktopDependencies(resolvePackage, fileExists)).not.toThrow();
    expect(resolvePackage.mock.calls).toEqual([
      ['cytoscape'],
      ['cytoscape-fcose'],
      ['better-sqlite3'],
      ['drizzle-orm/better-sqlite3'],
      ['@vscode/tree-sitter-wasm'],
    ]);
    expect(fileExists.mock.calls.map(([path]) => path)).toEqual([
      '/node_modules/@vscode/tree-sitter-wasm/wasm/tree-sitter-python.wasm',
      '/node_modules/@vscode/tree-sitter-wasm/wasm/tree-sitter-java.wasm',
      '/node_modules/@vscode/tree-sitter-wasm/wasm/tree-sitter-go.wasm',
      '/node_modules/@vscode/tree-sitter-wasm/wasm/tree-sitter-rust.wasm',
    ]);
  });

  it('recommends reinstalling dependencies when SQLite runtime packages are missing', () => {
    const resolvePackage = vi.fn((packageName: string): string => {
      if (packageName === 'better-sqlite3') {
        throw new Error('package not installed');
      }
      return `/node_modules/${packageName}`;
    });

    expect(() => verifyDesktopDependencies(resolvePackage, () => true)).toThrow(
      /"better-sqlite3".*npm ci.*npm run dev:desktop/,
    );
  });

  it('recommends reinstalling dependencies when fCoSE is missing', () => {
    const resolvePackage = vi.fn((packageName: string): string => {
      if (packageName === 'cytoscape-fcose') {
        throw new Error('package not installed');
      }
      return `/node_modules/${packageName}`;
    });

    expect(() => verifyDesktopDependencies(resolvePackage, () => true)).toThrow(
      /"cytoscape-fcose".*npm ci.*npm run dev:desktop/,
    );
  });

  it('fails with an actionable message if a required grammar file is absent', () => {
    const resolvePackage = vi.fn((packageName: string) =>
      packageName === '@vscode/tree-sitter-wasm'
        ? '/node_modules/@vscode/tree-sitter-wasm/wasm/tree-sitter.js'
        : `/node_modules/${packageName}`,
    );
    const fileExists = vi.fn((path: string) => !path.endsWith('tree-sitter-rust.wasm'));

    expect(() => verifyDesktopDependencies(resolvePackage, fileExists)).toThrow(
      /Tree-sitter WASM grammars.*"rust".*npm ci/,
    );
  });
});
