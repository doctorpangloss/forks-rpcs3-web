#pragma once

#include <atomic>
#include <cstdint>

namespace web_wait
{
	// Only wait_flag in the VM reservation bucket array has this contract.
	// Its generation is changed before every notification, including those
	// deferred by LV2. No other address is allowed into the direct queue.
	struct reservation_table
	{
		static constexpr unsigned stride = 128;
		static constexpr unsigned count = 1024;

		std::atomic<std::uintptr_t> base{0};

		bool contains(const void* ptr) const noexcept
		{
			const auto first = base.load(std::memory_order_relaxed);
			const auto offset = reinterpret_cast<std::uintptr_t>(ptr) - first;
			return first && offset < count * stride && !(offset % stride);
		}
	};

	inline constinit reservation_table reservations;
}
