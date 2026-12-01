import { FrameworkAnalyzerRegistry, LanguageAdapterRegistry } from './adapter-registry.js';
import { TreeSitterLanguageAdapter } from './tree-sitter-language-adapter.js';
import { TypeScriptJavaScriptAdapter } from './typescript-language-adapter.js';

/** Creates the built-in syntax adapter registry without loading any project-provided code. */
export function createDefaultLanguageAdapterRegistry(): LanguageAdapterRegistry {
  return new LanguageAdapterRegistry([
    new TypeScriptJavaScriptAdapter(),
    new TreeSitterLanguageAdapter('python'),
    new TreeSitterLanguageAdapter('java'),
    new TreeSitterLanguageAdapter('go'),
    new TreeSitterLanguageAdapter('rust'),
  ]);
}

/** Framework analyzers are intentionally opt-in and registered independently from parsers. */
export function createDefaultFrameworkAnalyzerRegistry(): FrameworkAnalyzerRegistry {
  return new FrameworkAnalyzerRegistry();
}
