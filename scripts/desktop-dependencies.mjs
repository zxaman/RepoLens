const REQUIRED_DESKTOP_PACKAGES = ['cytoscape', 'cytoscape-fcose'];

/** Fail before Angular/Vite starts with an actionable message for stale node_modules. */
export function verifyDesktopDependencies(resolvePackage) {
  const missingPackages = REQUIRED_DESKTOP_PACKAGES.filter((packageName) => {
    try {
      resolvePackage(packageName);
      return false;
    } catch {
      return true;
    }
  });

  if (missingPackages.length > 0) {
    const packageList = missingPackages.map((packageName) => `"${packageName}"`).join(', ');
    throw new Error(
      `The desktop dependencies ${packageList} are missing from node_modules. Run ` +
        '`npm ci` from the repository root after pulling dependency updates, then retry `npm run dev:desktop`.',
    );
  }
}
