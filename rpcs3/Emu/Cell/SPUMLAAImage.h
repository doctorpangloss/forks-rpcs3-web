#pragma once

#include <wasm_simd128.h>

namespace spu_mlaa
{
	// The verified overlay normally remains identical for thousands of
	// calls. Check every byte in parallel, including the caller and tables.
	// SPU code and cached snapshots need not be 16-byte aligned.
	template <unsigned Size>
	inline bool same_image(const unsigned char* previous, const unsigned char* current)
	{
		if constexpr (Size < 16)
		{
			for (unsigned i = 0; i < Size; i++)
				if (previous[i] != current[i])
					return false;
			return true;
		}
		else
		{
			const auto changed = [&](unsigned i)
			{
				return wasm_v128_xor(wasm_v128_load(previous + i), wasm_v128_load(current + i));
			};
			v128_t a = wasm_i32x4_splat(0), b = a, c = a, d = a;
			unsigned i = 0;
			for (; i + 64 <= Size; i += 64)
			{
				a = wasm_v128_or(a, changed(i));
				b = wasm_v128_or(b, changed(i + 16));
				c = wasm_v128_or(c, changed(i + 32));
				d = wasm_v128_or(d, changed(i + 48));
			}
			a = wasm_v128_or(wasm_v128_or(a, b), wasm_v128_or(c, d));
			for (; i + 16 <= Size; i += 16)
				a = wasm_v128_or(a, changed(i));
			// Overlap the preceding vector to stay inside the exact image.
			if constexpr (Size % 16)
				a = wasm_v128_or(a, changed(Size - 16));
			return !wasm_v128_any_true(a);
		}
	}
}
