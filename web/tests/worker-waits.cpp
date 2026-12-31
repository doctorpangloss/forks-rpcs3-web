#include "rpcs3/util/web_wait.hpp"
#include "rpcs3/util/web_reservation_wait.hpp"
#include "rpcs3/Emu/Cell/lv2/web_timer.h"

#include <cassert>
#include <thread>

int main()
{
	static_assert(web_timer::request_us(0, true) == 100);
	static_assert(web_timer::request_us(1, true) == 1);
	static_assert(web_timer::request_us(10, false) == 100);
	static_assert(web_timer::request_us(99, true) == 99);
	static_assert(web_timer::request_us(100, true) == 100);
	static_assert(web_timer::request_us(UINT64_MAX, true) == UINT64_MAX);
	static_assert(web_timer::short_deadline(10, 10, true));
	static_assert(!web_timer::short_deadline(10, 10, false));
	static_assert(!web_timer::short_deadline(0, 1, true));
	static_assert(!web_timer::short_deadline(10, 100, true));
	static_assert(!web_timer::short_deadline(101, 99, true));
	web_timer::yield_budget budget, peer;
	for (unsigned i = 0; i < web_timer::yield_budget::limit; ++i)
		assert(budget.try_yield(0));
	assert(!budget.try_yield(0) && !budget.misses);
	assert(budget.try_yield(0) && !peer.misses);
	assert(!budget.try_yield(1) && !budget.misses);
	assert(!budget.try_yield(UINT64_MAX));
	web_timer::poll_history history;
	history.observe(0x2072, 0x101);
	assert(!history.consume(1, 12, 0).line);
	history.observe(0x2070, 0x18a);
	const auto match = history.consume(1, 12, 0);
	assert(match.line == 0x2000 && match.version == 0x180);
	assert(!history.consume(1, 12, 0).line);
	history.observe(0x2070, 0x180);
	assert(!history.consume(1, 12, 0).line);
	history.observe(0x2070, 0x180);
	assert(!history.consume(1, 12, 10).line);
	history.observe(0x2070, 0x180);
	assert(!history.consume(1, 12, 0).line);
	history.observe(0x2070, 0x180);
	assert(!history.consume(2, 12, 0).line);
	history.observe(0x2070, 0x180);
	assert(!history.consume(2, 16, 0).line);
	history.observe(0x2080, 0x180);
	assert(!history.consume(2, 16, 0).line);
	// Wake only the generation field. The adjacent waiter count and all
	// other RPCS3 atomics use the normal atomic wait engine.
	web_wait::reservation_table table;
	alignas(128) static std::uint32_t slots[1026][32];
	assert(!table.contains(&slots[1][0]));
	table.base = reinterpret_cast<std::uintptr_t>(&slots[1][0]);
	assert(!table.contains(&slots[0][0]));
	assert(table.contains(&slots[1][0]));
	assert(table.contains(&slots[1024][0]));
	assert(!table.contains(&slots[1][1]));
	assert(!table.contains(&slots[1024][31]));
	assert(!table.contains(&slots[1025][0]));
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
