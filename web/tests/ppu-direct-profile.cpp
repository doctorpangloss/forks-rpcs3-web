#include "../../Utilities/WasmDirectHLE.h"
#include <cassert>
#include <thread>

struct test_clock
{
	using time_point = std::chrono::steady_clock::time_point;
	static inline thread_local unsigned reads = 0;
	static time_point now()
	{
		return time_point{} + std::chrono::microseconds(++reads);
	}
};

static std::atomic<unsigned> locks{}, unlocks{};

void wasm_direct_hle::record(nid id, std::uint64_t elapsed_ns)
{
	assert(id == sys_lwmutex_lock || id == sys_lwmutex_unlock);
	assert(elapsed_ns == 1000);
	(id == sys_lwmutex_lock ? locks : unlocks).fetch_add(1);
}

int main()
{
	using namespace wasm_direct_hle;
	// Turning profiling on mid-call cannot produce a bogus duration.
	{
		sample<test_clock> off(sys_lwmutex_lock);
		profile_imports = true;
	}
	assert(test_clock::reads == 0 && locks == 0);
	auto call = [](nid id)
	{
		for (int i = 0; i < 100; ++i)
		{
			sample<test_clock> active(id);
		}
		assert(test_clock::reads == 200);
	};
	std::thread a(call, sys_lwmutex_lock), b(call, sys_lwmutex_unlock);
	a.join();
	b.join();
	assert(locks == 100 && unlocks == 100);
}
