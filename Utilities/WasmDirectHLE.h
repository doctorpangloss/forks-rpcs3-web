#pragma once

#include <atomic>
#include <chrono>
#include <cstdint>

namespace wasm_direct_hle
{
	// sysPrxForUser calls with dedicated entry points instead of the generic
	// import bridge. Use the same NIDs for lowering and runtime attribution.
	enum nid : std::uint32_t
	{
		sys_lwmutex_lock = 359914559u,
		sys_lwmutex_unlock = 465699060u,
		sys_lwmutex_trylock = 2931263269u,
		sys_lwmutex_create = 797294831u,
		sys_lwmutex_destroy = 3276238092u,
		sys_time_get_system_time = 2221008168u,
		sys_ppu_thread_get_id = 890062158u,
	};

	inline std::atomic<bool> profile_imports{false};
	void record(nid id, std::uint64_t elapsed_ns);

	template <typename Clock = std::chrono::steady_clock>
	class sample
	{
		const nid id;
		const bool enabled = profile_imports.load(std::memory_order_relaxed);
		typename Clock::time_point start{};

	public:
		explicit sample(nid function) : id(function)
		{
			if (enabled) [[unlikely]]
				start = Clock::now();
		}

		sample(const sample&) = delete;
		sample& operator=(const sample&) = delete;

		~sample()
		{
			if (enabled) [[unlikely]]
				record(id, std::chrono::duration_cast<std::chrono::nanoseconds>(Clock::now() - start).count());
		}
	};
}
