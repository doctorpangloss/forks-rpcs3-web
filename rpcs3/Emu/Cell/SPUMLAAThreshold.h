#pragma once

#ifdef __wasm_simd128__
#include <wasm_simd128.h>
#endif

namespace spu_mlaa
{
	// The streaming SDK callback owns one 64 KiB tile in a triple buffer.
	// Its SPU loop prefetches the next group and stores all 64 pixels in the
	// current group, including padding. Only the alpha byte is replaced.
	inline constexpr unsigned tile_bytes = 0x10000;

	inline unsigned threshold_bytes(unsigned address, unsigned pixels)
	{
		if (!pixels || pixels > tile_bytes / 4 || (address & 15))
			return 0;
		const unsigned bytes = ((pixels + 63) & ~63u) * 4;
		return address <= 0x40000 - bytes ? bytes : 0;
	}

	inline void threshold_tile(unsigned char* tile, unsigned bytes, unsigned scale, unsigned floor)
	{
		// The SDK multiplies the peak RGB byte by a halfword, retains the
		// low 16 bits of the product and selects the high byte after max.
#ifdef __wasm_simd128__
		const auto alpha = wasm_i32x4_splat(255);
		const auto factor = wasm_i16x8_splat(static_cast<short>(scale));
		const auto minimum = wasm_i16x8_splat(static_cast<short>(floor << 8));
		for (unsigned i = 0; i < bytes; i += 16)
		{
			const auto pixel = wasm_v128_load(tile + i);
			const auto rg = wasm_u8x16_max(wasm_u32x4_shr(pixel, 8), wasm_u32x4_shr(pixel, 16));
			const auto peak = wasm_u8x16_max(rg, wasm_u32x4_shr(pixel, 24));
			const auto product = wasm_i16x8_mul(wasm_v128_and(peak, alpha), factor);
			const auto threshold = wasm_u16x8_shr(wasm_u16x8_max(product, minimum), 8);
			wasm_v128_store(tile + i, wasm_v128_bitselect(threshold, pixel, alpha));
		}
#else
		for (unsigned i = 0; i < bytes; i += 4)
		{
			unsigned peak = tile[i + 1];
			if (tile[i + 2] > peak) peak = tile[i + 2];
			if (tile[i + 3] > peak) peak = tile[i + 3];
			const unsigned intensity = (peak * scale >> 8) & 255;
			tile[i] = intensity > (floor & 255) ? intensity : (floor & 255);
		}
#endif
	}
}
