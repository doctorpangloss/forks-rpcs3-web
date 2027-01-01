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

	// A synchronous ready-count store can notify either generation (or
	// both). Associate only its own direct Wasm wakes with the publication.
	// In particular, never attribute a deferred LV2 wake to the last store.
	struct ready_publication
	{
		static inline thread_local const ready_publication* current = nullptr;
		const ready_publication* previous = current;
		std::uint32_t thread, address, workload;

		ready_publication(std::uint32_t id, std::uint32_t addr, std::uint32_t wid)
			: thread(id), address(addr), workload(wid)
		{
			current = this;
		}
		ready_publication(const ready_publication&) = delete;
		ready_publication& operator=(const ready_publication&) = delete;
		~ready_publication() { current = previous; }
	};
}
