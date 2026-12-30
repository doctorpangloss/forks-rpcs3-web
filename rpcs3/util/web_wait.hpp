#pragma once

#include <array>
#include <atomic>
#include <cstdint>
#include <limits>
#include <string>

// Each named RPCS3 worker writes its own row. No clocks, allocations or
// global counter contention in the wait path. The existing live-thread
// registry protects row lifetimes while the host takes a snapshot.
namespace web_wait
{
	// A released slot can be null or already occupied by another CPU.
	// The memory flag on a parked CPU then means reacquisition on resume.
	template <typename CPU, typename Slot>
	inline bool needs_vm_poll(bool waiting, bool memory, CPU* cpu, Slot* slot) noexcept
	{
		return !waiting || (memory && slot && slot->load() == cpu);
	}

	// memory.atomic.wait32 accepts signed nanoseconds. Preserve short
	// deadlines exactly and keep a cooperative recheck for infinite waits.
	constexpr std::int64_t timeout_ns(std::uint64_t requested, bool poll) noexcept
	{
		if (requested == std::numeric_limits<std::uint64_t>::max()) requested = 10'000'000;
		if (poll && requested > 1'000'000) return 1'000'000;
		constexpr auto max = std::numeric_limits<std::int64_t>::max();
		return requested > static_cast<std::uint64_t>(max) ? max : static_cast<std::int64_t>(requested);
	}

	using counters = std::array<std::atomic<std::uint32_t>, 9>;
	inline std::atomic<bool> enabled{false};
	inline thread_local counters local{};

	inline void record(std::int64_t ns, int result) noexcept
	{
		if (!enabled.load(std::memory_order_relaxed)) return;
		// Wasm wait32 returns 0 after notify, 1 on a value mismatch, and
		// 2 on timeout. Bucket actual timeouts by the requested duration.
		const unsigned index = result == 0 ? 0 : result == 1 ? 1 :
			ns <= 100'000 ? 2 : ns <= 200'000 ? 3 : ns <= 500'000 ? 4 :
			ns <= 1'000'000 ? 5 : ns <= 2'000'000 ? 6 : ns <= 10'000'000 ? 7 : 8;
		local[index].fetch_add(1, std::memory_order_relaxed);
	}

	std::string snapshot(bool start);
}
