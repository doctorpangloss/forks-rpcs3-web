#include "rpcs3/util/web_wait.hpp"

#include <cassert>
#include <thread>

int main()
{
	constexpr auto forever = std::numeric_limits<std::uint64_t>::max();
	static_assert(web_wait::timeout_ns(0, false) == 0);
	static_assert(web_wait::timeout_ns(499'999, true) == 499'999);
	static_assert(web_wait::timeout_ns(1'000'001, true) == 1'000'000);
	static_assert(web_wait::timeout_ns(1'000'001, false) == 1'000'001);
	static_assert(web_wait::timeout_ns(forever, true) == 1'000'000);
	static_assert(web_wait::timeout_ns(forever, false) == 10'000'000);
	static_assert(web_wait::timeout_ns(forever - 1, false) == std::numeric_limits<std::int64_t>::max());

	int cpu = 1, other = 2;
	std::atomic<int*> slot = &cpu;
	const auto poll = [&](bool wait, bool memory) { return web_wait::needs_vm_poll(wait, memory, &cpu, &slot); };
	assert(poll(false, false));
	assert(poll(false, true));
	assert(poll(true, true));
	assert(!poll(true, false));
	assert(!web_wait::needs_vm_poll(true, true, &cpu, static_cast<decltype(slot)*>(nullptr)));
	slot = nullptr;
	assert(!poll(true, true));
	assert(poll(false, true));

	// Another thread takes the old passive lock while we are parked.
	// Its waits must be accounted to its own TLS row.
	web_wait::enabled = true;
	std::thread replacement([&] {
		slot = &other;
		assert(web_wait::needs_vm_poll(true, true, &other, &slot));
		web_wait::record(1'000'000, 2);
		assert(web_wait::local[5] == 1);
	});
	replacement.join();
	assert(!poll(true, true));
	assert(web_wait::local[5] == 0);
	web_wait::record(web_wait::timeout_ns(forever, poll(true, true)), 2);
	web_wait::record(10'000'000, 0);
	web_wait::record(10'000'000, 1);
	assert(web_wait::local[7] == 1 && web_wait::local[0] == 1 && web_wait::local[1] == 1);
	web_wait::enabled = false;
	web_wait::record(10'000'000, 2);
	assert(web_wait::local[7] == 1);
}
