#pragma once

namespace spu_mlaa
{
	// The SDK uses FI(FREST(x)) both for positive span lengths and for
	// signed edge intersections. In both cases x is a nonzero integer
	// converted to f32. No subnormals or exponent saturation are possible.
	// Match RPCS3's approximate xfloat lowering, including exponent borrow.
	inline float reciprocal_estimate(float value, const unsigned* fractions)
	{
		const unsigned word = __builtin_bit_cast(unsigned, value);
		const unsigned estimate = fractions[(word >> 18) & 31];
		const unsigned base = (estimate & 0x7ffc00) << 9;
		const unsigned product = (estimate & 0x3ff) * (word & 0x7ffff);
		const unsigned exponent = (253 - ((word >> 23) & 255) - (product > base)) << 23;
		const unsigned fraction = ((base - product) >> (product > base ? 8 : 9)) & 0x7fffff;
		return __builtin_bit_cast(float, (word & 0x80000000) | exponent | fraction);
	}
}
