#pragma once
#include "SPUMLAAReciprocal.h"

#include <array>
#include <bit>
#include <cstdint>

// SPU MLAA edge pairing. Four distance rows and one lane of the candidate
// list describe a strip. Each completed run produces a 16-byte record with
// four endpoint offsets followed by four unsigned 16.16 fractional parts.
namespace spu_mlaa
{
	using word = std::uint32_t;
	using byte = std::uint8_t;
	constexpr word ls_size = 256 * 1024;
	constexpr word max_width = 1280;

	struct pair_input
	{
		std::array<word, 4> rows;
		word candidates, output, orientation, lane_and_steps, width_bytes;
		word width_lane1;
	};

	struct pair_output
	{
		alignas(16) std::array<byte, max_width * 16> data;
		word count;
	};

	inline word read16(const byte* p)
	{
		return (word{p[0]} << 8) | p[1];
	}

	inline void write16(byte* p, word v)
	{
		p[0] = static_cast<byte>(v >> 8);
		p[1] = static_cast<byte>(v);
	}

	// The SDK loads the Newton bias from LS. Preserve both separately
	// rounded operations and use the reciprocal of the installed AOT ABI.
	inline float intersection(int outside_a, int inside_a, int inside_b, int outside_b, int steps,
		const unsigned* fractions)
	{
		const int a = outside_a - inside_a;
		const int b = inside_b - outside_b;
		const int denominator = (a + b) * steps + b - a;
		const int numerator = (outside_a - outside_b) * steps + b - a;
		if (numerator == 0)
			return 0.f;
		// Parallel edges have no intersection in the accepted [0,1) interval.
		if (denominator == 0)
			return 1.f;
		const float d = static_cast<float>(denominator);
		const float estimate = fractions ? reciprocal_estimate(d, fractions) : 1.f / d;
		const float correction = 0x1.000002p0f - d * estimate;
		return (correction * estimate + estimate) * static_cast<float>(numerator);
	}

	// No writes to guest state until the caller accepts the complete strip.
	// Unrecognised layouts, interrupted runs and out-of-range candidates go
	// back to offline SPU code with the original registers and LS intact.
	inline bool pair_edges(const byte* ls, const pair_input& in, pair_output& out, const unsigned* fractions = nullptr)
	{
		const word lane = in.lane_and_steps >> 24;
		const word steps = in.lane_and_steps & 0xffffff;
		const word width = in.width_bytes;
		if (lane >= 4 || in.orientation > 1 || !width || width > max_width * 4 || (width & 15) ||
			!steps || steps > width / 4 || ((in.candidates | in.output) & 15) ||
			in.output > ls_size - 16 || in.candidates > ls_size - 16 || in.candidates >= in.output)
			return false;
		for (word row : in.rows)
			if ((row & 15) || row > ls_size - width || row + width > in.candidates)
				return false;

		const auto sample = [&](word row, word x) { return read16(ls + in.rows[row] + x); };
		const word edge = in.orientation ? 0x4000 : 0x8000;
		const word cross = edge ^ 0xc000;
		std::array<word, 4> fallback{}, position{};
		std::array<float, 4> weight{};
		out.count = 0;
		word x = 0;
		bool starts_at_left = false;
		bool next = true;
		for (word i = 0; i < steps; ++i)
		{
			const word slot = in.candidates + 16 * out.count;
			if (slot + 16 > in.output || in.output + 16 * (out.count + 1) > ls_size)
				return false;
			const byte* candidate = ls + slot + lane * 4;
			if (next)
				x = read16(candidate);
			if (x >= width || (x & 3))
				return false;
			const word target = read16(candidate + 2);
			const word distance = read16(ls + in.rows[1] + x + 2);
			if (distance > target || target >= width / 4 || next != (distance == 0))
				return false;
			if (next)
			{
				fallback.fill(0xffff);
				position.fill(0xffff);
				weight.fill(0.f);
			}
			next = distance == target;

			// The SPU boundary shuffle uses the other end of the same
			// quadword for the missing neighbour at a strip boundary.
			if ((!x && i) || (x == width - 4 && i + 1 != steps))
				return false;
			if (!i) starts_at_left = !x;
			// A two-step call bypasses the loop setup. Its final vector
			// uses the original second lane of r11 for the right clamp and
			// retains the first load's left clamp until the last column.
			const bool left_clamp = starts_at_left && (!i || (steps == 2 && x <= width - 8));
			const word right_limit = steps == 2 ? in.width_lane1 : width;
			const bool right_clamp = i && i + 1 == steps &&
				static_cast<int>(x) > std::bit_cast<int>(right_limit - 8);
			const word left = left_clamp && !(x & 15) ? x + 12 : x - 4;
			const word right = right_clamp && (x & 15) == 12 ? x - 12 : x + 4;
			const word a0 = sample(0, left), a1 = sample(0, right);
			const word b0 = sample(1, left), b1 = sample(1, x), b2 = sample(1, right);
			const word c0 = sample(2, left), c1 = sample(2, x), c2 = sample(2, right);
			const word d0 = sample(3, left), d1 = sample(3, right);
			const auto endpoint = [&](word k, word outer, word inner, word neighbour, word other,
				word crossing, word crossing_mask)
			{
				if (!(inner & edge))
					return;
				if ((k & 1) || fallback[k] == 0xffff)
					fallback[k] = x;
				if (!(crossing & crossing_mask) || (!(k & 1) && weight[k] != 0.f))
					return;
				const int length = 1 + static_cast<int>((k & 1) ? distance : target - distance);
				const float t = intersection(outer & 0x3fff, inner & 0x3fff, neighbour & 0x3fff, other & 0x3fff, length, fractions);
				if (std::bit_cast<word>(t) < 0x3f800000u)
				{
					position[k] = x;
					weight[k] = t;
				}
			};
			endpoint(0, a0, b0, b1, c1, a0, cross);
			endpoint(1, c1, b1, b2, a1, a1, cross);
			endpoint(2, d0, c0, c1, b1, c0, cross);
			endpoint(3, b1, c1, c2, d1, c2, edge);
			if (next)
			{
				byte* record = out.data.data() + 16 * out.count++;
				for (word k = 0; k < 4; ++k)
				{
					const bool half = position[k] == 0xffff && fallback[k] != 0xffff;
					write16(record + k * 2, half ? fallback[k] : position[k]);
					write16(record + 8 + k * 2, half ? 0x8000 : static_cast<word>(weight[k] * 65536.f));
				}
			}
			x += 4;
		}
		return next;
	}
}
