# Installation

## Development checkout

1. Install Node.js `>=22.12.0` and npm 10 or newer.
2. Clone the repository.
3. Run `npm ci` from the repository root. npm workspaces install the locked desktop, CLI, and package dependencies together; Electron's native binary is normally fetched as part of its package setup. Rerun `npm ci` after pulling updates that change dependencies (including the SQLite native driver, `cytoscape-fcose`, or Tree-sitter packages) before starting the desktop app.
4. Run `npm run build` and `npm test` to validate the checkout.

## Start the renderer

```bash
ng serve
```

Run this from the repository root. `npm start` (or `npm run dev:web`) is an optional alias for the same Angular CLI command. The Angular workspace is configured at the repository root, and the renderer resolves `@repolens/shared` directly from its workspace source, so no separate shared-package build is needed first. The server listens on port 4200. It is a renderer-only preview; the Electron preload bridge is not available in a normal browser.

## Start the desktop shell

```bash
npm run dev:desktop
```

This builds shared packages and the Electron main/preload code, starts the Angular renderer, then opens Electron. A graphical desktop session and a successful download of the Electron binary are required. On first launch, the app opens `repolens.sqlite` in Electron `userData` and imports any earlier project/settings/scan-history JSON stores. The database is never created in the imported repository. The repository currently has no packaged installer; cross-platform packaging and packaged native-driver verification remain later release gates. See [Persistence](PERSISTENCE.md).

## CLI

```bash
npm run build:cli
npm run cli -- --version
npm run cli -- --help
```

The CLI foundation currently supports only version and help output. It does not register projects or analyze repositories yet.
