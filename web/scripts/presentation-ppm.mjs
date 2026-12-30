// The capture readback has already removed the WebGPU pitch padding.
export function encodePresentationPpm({ pixels, width, height, format }) {
  if (!(pixels instanceof Uint8Array) || !Number.isSafeInteger(width) || width <= 0 ||
      !Number.isSafeInteger(height) || height <= 0 || pixels.byteLength !== width * height * 4 ||
      !/^(bgra|rgba)8unorm(-srgb)?$/.test(format)) {
    throw new Error("Core did not supply an RGBA8 or BGRA8 presentation image");
  }
  const header = Buffer.from(`P6\n${width} ${height}\n255\n`);
  const output = Buffer.allocUnsafe(header.length + 3 * width * height);
  header.copy(output);
  const red = format.startsWith("bgra") ? 2 : 0;
  for (let src = 0, dst = header.length; src < pixels.length; src += 4) {
    output[dst++] = pixels[src + red];
    output[dst++] = pixels[src + 1];
    output[dst++] = pixels[src + 2 - red];
  }
  return output;
}
