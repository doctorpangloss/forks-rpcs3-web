#pragma once

#include <stdint.h>
#ifdef __wasm_simd128__
#include <wasm_simd128.h>
#endif

namespace spurs_policy
{
	// Byte layout of the first 128 bytes of CellSpurs. Each contention
	// byte holds workloads i and i + 16 in the low and high nibble.
	struct kernel2_line
	{
		uint8_t ready[32];
		uint8_t current[16];
		uint8_t pending[16];
		uint8_t reserved40[16];
		uint8_t maximum[16];
		uint8_t reserved60[12];
		uint8_t flag[4];
		uint8_t signal1[2];
		uint8_t message;
		uint8_t idling;
		uint8_t flags;
		uint8_t trace_control;
		uint8_t workers;
		uint8_t receiver;
		uint8_t signal2[2];
		uint8_t reserved7a[6];
	};
	static_assert(sizeof(kernel2_line) == 128);

	// Prefix of the resident kernel context, including the scheduling
	// line fetched into the temporary area by GETLLAR.
	struct kernel2_context
	{
		kernel2_line line;
		uint8_t local[16];
		uint8_t local_pending[16];
		uint8_t priority[16];
		uint8_t reserved_b0[24];
		uint8_t spu[4];
		uint8_t reserved_cc[16];
		uint8_t current_id[4];
		uint8_t reserved_e0[11];
		uint8_t idling;
		uint8_t runnable[4];
	};
	static_assert(sizeof(kernel2_context) == 240);

	struct kernel2_selection
	{
		uint32_t workload;
		uint32_t status;
		// The two non-preferred words of r3 also survive the return.
		uint64_t tail = 0x2000000020ull;

		uint64_t value() const
		{
			return (uint64_t{workload} << 32) | status;
		}
	};

	inline uint32_t kernel2_word(const uint8_t* p)
	{
		return (uint32_t{p[0]} << 24) | (uint32_t{p[1]} << 16) | (uint32_t{p[2]} << 8) | p[3];
	}

	inline void kernel2_store(uint8_t* p, uint32_t value)
	{
		for (unsigned i = 0; i < 4; ++i) p[i] = static_cast<uint8_t>(value >> (24 - i * 8));
	}

	inline unsigned kernel2_status(const kernel2_line& line, const uint8_t* effective, unsigned i)
	{
		const unsigned index = i & 15;
		const unsigned count = (effective[index] >> ((i / 16) * 4)) & 15;
		const auto* signals = i < 16 ? line.signal1 : line.signal2;
		return (line.ready[i] > count ? 1u : 0u) |
			(signals[index / 8] & (0x80u >> (i & 7)) ? 2u : 0u) |
			(kernel2_word(line.flag) == 0 && line.receiver == i ? 4u : 0u);
	}

	inline unsigned kernel2_rank_scalar(const kernel2_context& c, const uint8_t* effective, unsigned current)
	{
		unsigned best = 0;
		unsigned selected = 32;
		for (unsigned i = 0; i < 32; ++i)
		{
			const unsigned index = i & 15;
			const unsigned shift = (i / 16) * 4;
			const unsigned priority = (c.priority[index] >> shift) & 15;
			const unsigned count = (effective[index] >> shift) & 15;
			const unsigned limit = (c.line.maximum[index] >> shift) & 15;
			if (!priority || count >= limit || !(c.runnable[i / 8] & (0x80u >> (i & 7))) ||
				!kernel2_status(c.line, effective, i)) continue;
			const unsigned weight = (priority << 4) | (current == i ? 4 : 0);
			if (weight > best)
			{
				best = weight;
				selected = i;
			}
		}
		return selected;
	}

#ifdef __wasm_simd128__
	inline v128_t kernel2_mask(const uint8_t* bits)
	{
		const auto pair = wasm_v128_load16_splat(bits);
		const auto bytes = wasm_i8x16_shuffle(pair, pair, 0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 1, 1, 1, 1);
		const auto mask = wasm_u8x16_make(128, 64, 32, 16, 8, 4, 2, 1, 128, 64, 32, 16, 8, 4, 2, 1);
		return wasm_i8x16_eq(wasm_v128_and(bytes, mask), mask);
	}

	inline unsigned kernel2_rank(const kernel2_context& c, const uint8_t* effective, unsigned current)
	{
		const auto& line = c.line;
		const auto priority = wasm_v128_load(c.priority);
		const auto limit = wasm_v128_load(line.maximum);
		const auto count = wasm_v128_load(effective);
		const auto flag = wasm_u8x16_splat(kernel2_word(line.flag) == 0 ? line.receiver : 0xff);
		const auto weights = [&](unsigned bank, const uint8_t* signals)
		{
			const auto ids = wasm_i8x16_add(wasm_u8x16_splat(bank * 16),
				wasm_i8x16_make(0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15));
			const auto nibble = [bank](v128_t value)
			{
				return bank ? wasm_u8x16_shr(value, 4) : wasm_v128_and(value, wasm_i8x16_splat(15));
			};
			const auto used = nibble(count);
			const auto rank = nibble(priority);
			const auto ready = wasm_u8x16_gt(wasm_v128_load(line.ready + bank * 16), used);
			const auto notification = wasm_v128_or(kernel2_mask(signals), wasm_i8x16_eq(ids, flag));
			const auto eligible = wasm_v128_and(wasm_v128_or(ready, notification), kernel2_mask(c.runnable + bank * 2));
			const auto available = wasm_v128_and(wasm_u8x16_gt(nibble(limit), used), wasm_i8x16_gt(rank, wasm_i8x16_splat(0)));
			const auto affinity = wasm_v128_and(wasm_i8x16_eq(ids, wasm_u8x16_splat(current)), wasm_i8x16_splat(4));
			return wasm_v128_and(wasm_v128_and(eligible, available), wasm_v128_or(wasm_i8x16_shl(rank, 4), affinity));
		};

		const auto low = weights(0, line.signal1);
		const auto high = weights(1, line.signal2);
		auto best = wasm_u8x16_max(low, high);
		best = wasm_u8x16_max(best, wasm_i64x2_shuffle(best, best, 1, 0));
		best = wasm_u8x16_max(best, wasm_i32x4_shuffle(best, best, 1, 0, 3, 2));
		best = wasm_u8x16_max(best, wasm_i16x8_shuffle(best, best, 1, 0, 3, 2, 5, 4, 7, 6));
		best = wasm_u8x16_max(best, wasm_i8x16_shuffle(best, best, 1, 0, 3, 2, 5, 4, 7, 6, 9, 8, 11, 10, 13, 12, 15, 14));
		if (!wasm_v128_any_true(best)) return 32;
		// Wasm bitmask puts lane zero in the LSB. Ties prefer the lowest workload ID.
		const unsigned winners = wasm_i8x16_bitmask(wasm_i8x16_eq(low, best)) |
			(wasm_i8x16_bitmask(wasm_i8x16_eq(high, best)) << 16);
		return __builtin_ctz(winners);
	}
#else
	inline constexpr auto kernel2_rank = kernel2_rank_scalar;
#endif

	enum class idle_action : uint32_t { ready, publish, wait, exit_group, unsupported };

	// The service holds a reservation on the scheduling line throughout
	// this decision. A wait consumes the reservation-loss event *before*
	// attempting PUTLLC. The caller must retry any failed conditional store.
	inline idle_action kernel2_idle(kernel2_context& c)
	{
		auto& line = c.line;
		const auto spu = kernel2_word(c.spu);
		if (!(line.flags & 0x40) || spu >= line.workers || line.workers > 8)
			return idle_action::unsupported;

		const unsigned bit = 1u << spu;
		const bool was_idle = (line.idling & bit) != 0;
		if (line.flags & 0x80)
		{
			unsigned count = 0;
			for (auto mask = line.idling; mask; mask &= mask - 1) ++count;
			if (count == line.workers) return idle_action::exit_group;
		}
		if ((line.message & bit) || kernel2_rank(c, line.current, kernel2_word(c.current_id)) < 32)
		{
			line.idling &= ~bit;
			return idle_action::ready;
		}
		line.idling |= bit;
		return was_idle ? idle_action::wait : idle_action::publish;
	}

	// Prepare exactly the scratch line presented to PUTLLC. The resident
	// kernel writes idling before that command, but a failed attempt must
	// retain the old private deltas for subtraction on the next GETLLAR.
	template <auto Rank = kernel2_rank>
	inline kernel2_selection prepare_kernel2(kernel2_context& c, bool poll)
	{
		auto& line = c.line;
		const uint32_t current = kernel2_word(c.current_id);
		const uint32_t spu = kernel2_word(c.spu);
		const uint32_t service = 32;
		uint8_t effective[16];
		for (unsigned j = 0; j < 16; j += 4)
		{
			// SPU SF and A work on four packed big-endian bytes at a time.
			const uint32_t used = kernel2_word(line.current + j) - kernel2_word(c.local + j);
			const uint32_t pending = kernel2_word(line.pending + j) - kernel2_word(c.local_pending + j);
			uint32_t other = pending;
			if (current < service && (current & 12) == j)
			{
				const unsigned shift = (3 - (current & 3)) * 8 + (current / 16) * 4;
				other &= ~(15u << shift);
			}
			kernel2_store(effective + j, poll ? used + other : used);
			kernel2_store(line.pending + j, pending);
			if (!poll) kernel2_store(line.current + j, used);
		}

		kernel2_selection result{service, 0};
		const uint32_t message = uint32_t{1} << (spu & 31);
		if (line.message & message)
		{
			result.tail = 0;
			c.idling = 0;
			if (!poll || current == service) line.message &= ~message;
		}
		else
		{
			const unsigned selected = Rank(c, effective, current);
			result.workload = selected;
			// CLZ of an empty mask returns 32. The stock selector still
			// rotates the upper status vector by the low four bits of that
			// index, picking lane zero of the upper bank.
			result.status = kernel2_status(line, effective, selected == service ? 16 : selected);
			c.idling = selected == service;
			if (!poll || current == selected)
			{
				if (selected < service)
				{
					auto* signals = selected < 16 ? line.signal1 : line.signal2;
					signals[(selected % 16) / 8] &= ~(0x80u >> (selected % 8));
				}
				if (line.receiver == selected) kernel2_store(line.flag, 0xffffffffu);
			}
		}

		const unsigned selected = result.workload;
		if (selected < service && (!poll || current != selected))
		{
			const unsigned j = selected % 16;
			const unsigned delta = selected < 16 ? 1 : 16;
			auto* word = (poll ? line.pending : line.current) + (j & ~3u);
			kernel2_store(word, kernel2_word(word) + (delta << (24 - (j & 3) * 8)));
		}
		return result;
	}

	inline void commit_kernel2(kernel2_context& c, bool poll, kernel2_selection result)
	{
		const unsigned selected = result.workload;
		for (auto& item : c.local_pending) item = 0;
		if (!poll)
		{
			for (auto& item : c.local) item = 0;
			kernel2_store(c.current_id, selected);
		}
		if (selected < 32 && (!poll || kernel2_word(c.current_id) != selected))
		{
			(poll ? c.local_pending : c.local)[selected % 16] = selected < 16 ? 1 : 16;
		}
	}

	// Native RPCS3 and the shadow verifier operate on a private copy.
	template <auto Rank = kernel2_rank>
	inline kernel2_selection select_kernel2(kernel2_context& c, bool poll)
	{
		const auto result = prepare_kernel2<Rank>(c, poll);
		commit_kernel2(c, poll, result);
		return result;
	}
}
