// One offline-compiled PPU executable per worker. The owner terminates this
// worker on delivery, failure or an unsupported module transfer.
self.onmessage = async ({ data: url }) => {
  try {
    const response = await fetch(url);
    if (!response.ok) throw new Error(`PPU AOT part fetch returned ${response.status} for ${url}`);
    const module = await WebAssembly.compileStreaming(response);
    self.postMessage({ module });
  } catch (error) {
    if (error.name === "DataCloneError") self.postMessage({ unsupported: true });
    else self.postMessage({ error: error.message || String(error) });
  }
};
