#pragma once
#include <cstdint>

namespace web_timer
{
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
