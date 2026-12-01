import type { FrameworkAnalyzer, LanguageAdapter } from '@repolens/core';
import type { ScanFile } from '@repolens/shared';

export class LanguageAdapterRegistry {
  private readonly adaptersById = new Map<string, LanguageAdapter>();

  constructor(adapters: readonly LanguageAdapter[] = []) {
    for (const adapter of adapters) {
      this.register(adapter);
    }
  }

  register(adapter: LanguageAdapter): void {
    validateLanguageAdapter(adapter);
    if (this.adaptersById.has(adapter.id)) {
      throw new Error(`A language adapter with ID "${adapter.id}" is already registered.`);
    }
    this.adaptersById.set(adapter.id, adapter);
  }

  get(id: string): LanguageAdapter | null {
    return this.adaptersById.get(id) ?? null;
  }

  /** Returns null rather than guessing when two adapters both claim a scanned file. */
  forFile(file: ScanFile): LanguageAdapter | null {
    const extension = file.extension.toLowerCase();
    const candidates = [...this.adaptersById.values()].filter(
      (adapter) =>
        adapter.supportedExtensions.includes(extension) &&
        adapter.displayNames.includes(file.language ?? '') &&
        adapter.detect(file),
    );
    return candidates.length === 1 ? (candidates[0] ?? null) : null;
  }

  list(): readonly LanguageAdapter[] {
    return [...this.adaptersById.values()].sort((left, right) => left.id.localeCompare(right.id));
  }

  get size(): number {
    return this.adaptersById.size;
  }
}

export class FrameworkAnalyzerRegistry {
  private readonly analyzersById = new Map<string, FrameworkAnalyzer>();

  constructor(analyzers: readonly FrameworkAnalyzer[] = []) {
    for (const analyzer of analyzers) {
      this.register(analyzer);
    }
  }

  register(analyzer: FrameworkAnalyzer): void {
    if (!/^[a-z][a-z0-9._-]{0,63}$/.test(analyzer.id)) {
      throw new TypeError(`Invalid framework-analyzer ID "${analyzer.id}".`);
    }
    if (analyzer.name.trim().length === 0 || analyzer.name.length > 128) {
      throw new TypeError(`Invalid framework-analyzer name for "${analyzer.id}".`);
    }
    if (this.analyzersById.has(analyzer.id)) {
      throw new Error(`A framework analyzer with ID "${analyzer.id}" is already registered.`);
    }
    this.analyzersById.set(analyzer.id, analyzer);
  }

  get(id: string): FrameworkAnalyzer | null {
    return this.analyzersById.get(id) ?? null;
  }

  list(): readonly FrameworkAnalyzer[] {
    return [...this.analyzersById.values()].sort((left, right) => left.id.localeCompare(right.id));
  }

  discover(input: Parameters<FrameworkAnalyzer['detect']>[0]): readonly FrameworkAnalyzer[] {
    return this.list().filter((analyzer) => analyzer.detect(input));
  }

  get size(): number {
    return this.analyzersById.size;
  }
}

function validateLanguageAdapter(adapter: LanguageAdapter): void {
  if (!/^[a-z][a-z0-9_-]{0,63}$/.test(adapter.id)) {
    throw new TypeError(`Invalid language-adapter ID "${adapter.id}".`);
  }
  if (adapter.displayName.trim().length === 0 || adapter.displayName.length > 128) {
    throw new TypeError(`Invalid display name for language adapter "${adapter.id}".`);
  }
  if (adapter.parserName.trim().length === 0 || adapter.parserName.length > 128) {
    throw new TypeError(`Invalid parser name for language adapter "${adapter.id}".`);
  }
  if (adapter.parserVersion.trim().length === 0 || adapter.parserVersion.length > 64) {
    throw new TypeError(`Invalid parser version for language adapter "${adapter.id}".`);
  }
  if (adapter.displayNames.length === 0 || adapter.supportedExtensions.length === 0) {
    throw new TypeError(`Language adapter "${adapter.id}" must declare names and extensions.`);
  }
  const extensionSet = new Set<string>();
  for (const extension of adapter.supportedExtensions) {
    if (
      !/^\.[a-z0-9][a-z0-9.+_-]{0,30}$/.test(extension) ||
      extension !== extension.toLowerCase()
    ) {
      throw new TypeError(`Language adapter "${adapter.id}" declares an invalid extension.`);
    }
    if (extensionSet.has(extension)) {
      throw new TypeError(`Language adapter "${adapter.id}" repeats extension "${extension}".`);
    }
    extensionSet.add(extension);
  }
  const capabilityNames = new Set<string>();
  for (const capability of adapter.getCapabilities()) {
    if (capabilityNames.has(capability.capability)) {
      throw new TypeError(
        `Language adapter "${adapter.id}" repeats capability "${capability.capability}".`,
      );
    }
    capabilityNames.add(capability.capability);
  }
}
