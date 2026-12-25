/**
 * Loader hook that makes `import('usearch')` fail, simulating a missing or broken native prebuild.
 * Registered by `test/usearch-fallback.test.mjs` before the engine modules are imported.
 */
export async function resolve(specifier, context, nextResolve) {
  if (specifier === 'usearch') throw new Error('simulated missing usearch native build');
  return nextResolve(specifier, context);
}
