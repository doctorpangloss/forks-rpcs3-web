#pragma once

#include <atomic>
#include <chrono>
#include <cstdint>
#include <cstring>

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

	// These direct imports do not enter BIND_FUNC. The native binder
	// snapshots r3..r10 before LV2 can use r3 for the mutex wait result.
	struct call_context
	{
		const std::uint32_t entry;

		template <typename Ppu>
		explicit call_context(Ppu& ppu) : entry(ppu.cia)
		{
			std::memcpy(ppu.syscall_args, &ppu.gpr[3], sizeof(ppu.syscall_args));
		}

		template <typename Ppu>
		std::uint64_t retry(Ppu& ppu) const
		{
			// fast_call restores syscall_args and subtracts one instruction.
			ppu.cia = entry + 4;
			return ppu.syscall_args[0];
		}
	};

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
