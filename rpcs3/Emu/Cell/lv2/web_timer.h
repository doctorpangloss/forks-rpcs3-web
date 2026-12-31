#pragma once
#include <cstdint>

namespace web_timer
{
	// This is a hint about a guest polling loop, never a guest reservation.
	// Only shorten the host backoff for repeated zero sleeps following reads
	// of the same line. Always resume at the guest's own predicate.
	struct observation
	{
		std::uint32_t line = 0;
		std::uint64_t version = 0;
	};

	struct poll_history
	{
		observation read{};
		std::uint32_t last_line = 0, last_pc = 0, last_thread = 0;

		void observe(std::uint32_t address, std::uint64_t stamp)
		{
			read = {address & ~127u, stamp & ~std::uint64_t{127}};
		}

		observation consume(std::uint32_t thread, std::uint32_t pc, std::uint64_t requested)
		{
			const auto candidate = requested ? observation{} : read;
			read = {};
			const bool repeat = candidate.line == last_line && pc == last_pc && thread == last_thread;
			last_line = candidate.line;
			last_pc = pc;
			last_thread = thread;
			return repeat ? candidate : observation{};
		}
	};

#ifdef __EMSCRIPTEN__
	inline bool poll_wakes = false; // Set once before workers start.
	inline thread_local poll_history history;
	inline thread_local observation pending;
#endif

	// Giving up a PPU slot only helps when an equal-priority peer can
	// take it. After a bounded burst without a handoff, let the existing
	// timed path release the slot for lower priorities and SPU workers.
	struct yield_budget
	{
		static constexpr unsigned limit = 4;
		unsigned misses = 0;

		bool try_yield(std::uint64_t requested)
		{
			if (requested || misses == limit)
			{
				misses = 0;
				return false;
			}
			++misses;
			return true;
		}
	};

	// A zero-duration poll must still give other LV2 threads a turn on
	// Wasm. Positive guest deadlines can use the normal LV2 timeout queue.
	constexpr std::uint64_t request_us(std::uint64_t requested, bool deadlines)
	{
		return requested && deadlines ? requested : requested < 100 ? 100 : requested;
	}

	constexpr bool short_deadline(std::uint64_t requested, std::uint64_t adjusted, bool deadlines)
	{
		return deadlines && requested && requested < 100 && adjusted && adjusted < 100;
	}
}
