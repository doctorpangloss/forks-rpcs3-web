#pragma once
#include "SPUMLAAReciprocal.h"

// SDK primary edge blend. The caller has finished compacting the two span
// lists. Primary records run backwards at a 32-byte stride. A later record
// can read pixels written by an earlier one, including in the opposite row.
namespace spu_mlaa
{
	inline constexpr unsigned blend_row_bytes = 1280 * 4;
	inline constexpr unsigned blend_row_base = 0x18880;
	inline constexpr unsigned blend_list_end = 0x368c0;

	inline unsigned blend_load(const unsigned char* p)
	{
		unsigned value;
		__builtin_memcpy(&value, p, sizeof(value));
		return value;
	}

	inline unsigned blend_word(const unsigned char* p)
	{
		return __builtin_bswap32(blend_load(p));
	}

	struct primary_rows
	{
		unsigned a, b;
	};

	inline bool primary_inputs(const unsigned char* ls, unsigned descriptor, unsigned count, unsigned masks, primary_rows& rows)
	{
		if (descriptor != blend_list_end || !count || count > 1280 || masks != 0xb4c0)
			return false;
		const auto row = [](unsigned address)
		{
			const unsigned offset = address - blend_row_base;
			return offset < 8 * blend_row_bytes && offset % blend_row_bytes == 0;
		};
		const auto* p = ls + descriptor;
		rows = {blend_word(p + 8), blend_word(p + 12)};
		if (!row(rows.a) || !row(rows.b) || rows.a == rows.b)
			return false;
		// Validate the entire list before the first write. Unknown variants
		// must be able to resume at the original entry without rollback.
		for (unsigned i = 0; i < count; ++i, p -= 32)
		{
			const unsigned limits = blend_word(p);
			const unsigned start = limits >> 16, end = limits & 0xffff;
			const unsigned a = blend_word(p + 8), b = blend_word(p + 12);
			if ((limits & 0x30003) || start > end || end >= blend_row_bytes ||
				!((a == rows.a && b == rows.b) || (a == rows.b && b == rows.a)))
				return false;
		}
		return true;
	}

	// LS byte order is A,R,G,B. Two independent eight-bit products per
	// word are safe because each channel's weights add up to exactly 256.
	inline void blend_rgb(unsigned char* dst, unsigned pixel, unsigned other, unsigned weight)
	{
		// ROTMI precedes MPYA. The initial four lanes can produce 0x10000
		// before the next vector's saturation, so keep may actually be 257.
		// In this case RGB channels must wrap independently after the shift.
		const unsigned keep = ((weight >> 8) & 65535) + 1;
		if (keep > 256) [[unlikely]]
		{
			for (unsigned shift = 8; shift < 32; shift += 8)
			{
				const unsigned a = (pixel >> shift) & 255, b = (other >> shift) & 255;
				dst[shift / 8] = static_cast<unsigned char>((b * 256 + (a - b) * keep) >> 8);
			}
			return;
		}
		const unsigned mix = 256 - keep;
		const unsigned rb = ((pixel >> 8) & 0xff00ff) * keep + ((other >> 8) & 0xff00ff) * mix;
		const unsigned g = ((pixel >> 8) & 0xff00) * keep + ((other >> 8) & 0xff00) * mix;
		const unsigned rgb = (pixel & 255) | (rb & 0xff00ff00) | (g & 0xff0000);
		__builtin_memcpy(dst, &rgb, sizeof(rgb));
	}

	inline void blend_primary(const unsigned char* ls, unsigned count, const primary_rows& rows,
		unsigned char* row_a, unsigned char* row_b, const unsigned* fractions)
	{
		const auto* p = ls + blend_list_end;
		for (; count; --count, p -= 32)
		{
			const unsigned limits = blend_word(p), weights = blend_word(p + 4);
			const unsigned left = limits >> 18, right = (limits & 0xffff) >> 2;
			const unsigned wa = weights >> 16, wb = weights & 0xffff;
			const unsigned mid = (left + right) >> 1;
			const unsigned start = wa ? left : mid, end = wb ? right : mid;
			const unsigned length = right - left + 1;
			const float reciprocal = fractions ? reciprocal_estimate(static_cast<float>(length), fractions) : 1.0f / length;
			const unsigned da = wa ? static_cast<unsigned>((131072 - 2 * wa) * reciprocal) : 0;
			const unsigned db = wb ? static_cast<unsigned>((131072 - 2 * wb) * reciprocal) : 0;
			const bool forward = blend_word(p + 8) == rows.a;
			auto* a = forward ? row_a : row_b;
			auto* b = forward ? row_b : row_a;
			for (unsigned x = start; x <= end; ++x)
			{
				unsigned ka = 65535, kb = 65535;
				if (x == mid && (mid & 1))
				{
					ka -= da >> 3;
					kb -= db >> 3;
				}
				else if (x <= mid && wa)
				{
					ka = wa + (da >> 1) + (x - start) * da;
					// The guest saturates after advancing the first vector.
					if (x - start >= 4 && ka > 65535) ka = 65535;
				}
				else if (x > mid)
				{
					kb -= (x - mid - 1) * db + ((mid & 1) ? db : db >> 1);
				}
				const unsigned offset = x * 4;
				const unsigned pa = blend_load(a + offset), pb = blend_load(b + offset);
				if (ka < 0xff00 || ka > 65535) blend_rgb(a + offset, pa, pb, ka);
				if (kb < 0xff00 || kb > 65535) blend_rgb(b + offset, pb, pa, kb);
			}
		}
	}
}
