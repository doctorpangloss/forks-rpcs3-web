// The SPU program hash identifies the original instructions. It does not
// encode how a particular offline compiler lowered a reciprocal estimate.
// Zero is the *legacy* division ABI. Unknown or heterogeneous bundles must
// avoid both native and legacy providers, including the edge intersection.
export const unknownReciprocalAbi = 0xffffffff;
export function frestFiAbi(sources, programs, baseManifest) {
  if (!sources.length || !programs?.length) return unknownReciprocalAbi;
  const versions = new Map();
  for (const { symbol, frestFiAbi } of programs) {
    const name = symbol + ".wasm.ll";
    if (versions.has(name) && versions.get(name) !== frestFiAbi) return unknownReciprocalAbi;
    versions.set(name, frestFiAbi);
  }
  const abi = versions.get(sources[0]);
  if ((abi !== 0 && abi !== 1) || (baseManifest && (baseManifest.frestFiAbi ?? 0) !== abi)) return unknownReciprocalAbi;
  return sources.every(source => versions.get(source) === abi) ? abi : unknownReciprocalAbi;
}
