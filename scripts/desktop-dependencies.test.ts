import { describe, expect, it, vi } from 'vitest';
import { verifyDesktopDependencies } from './desktop-dependencies.mjs';

describe('desktop development dependencies', () => {
  it('resolves Cytoscape and fCoSE before starting the renderer', () => {
    const resolvePackage = vi.fn((packageName: string) => `/node_modules/${packageName}`);

    expect(() => verifyDesktopDependencies(resolvePackage)).not.toThrow();
    expect(resolvePackage.mock.calls).toEqual([['cytoscape'], ['cytoscape-fcose']]);
  });

  it('recommends reinstalling dependencies when fCoSE is missing', () => {
    const resolvePackage = vi.fn((packageName: string): string => {
      if (packageName === 'cytoscape-fcose') {
        throw new Error('package not installed');
      }
      return `/node_modules/${packageName}`;
    });

    expect(() => verifyDesktopDependencies(resolvePackage)).toThrow(
      /"cytoscape-fcose".*npm ci.*npm run dev:desktop/,
    );
  });
});
