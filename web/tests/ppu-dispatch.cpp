#include "../../rpcs3/Emu/Cell/PPUWasmDispatch.h"
#include "../../Utilities/WasmStubMap.h"
#include <atomic>
#include <cassert>
#include <thread>

int main()
{
	using namespace ppu_wasm_slot;
	// Two bctr sites in one function must never inherit each other's cases.
	// The dispatch fallback owns back edges, other functions and HLE entries.
	const wasm_codegen::jump_table_entry tables[] = {
		{0x1010, {0x1090, 0x1000, 0x1010, 0x1020, 0x1020, 0x1021, 0x1080, 0x2000}},
		{0x1050, {0x10a0}},
	};
	const auto local = [](std::uint32_t dest) { return dest < 0x2000 && dest != 0x1080; };
	using wasm_codegen::local_jump_targets;
	assert(local_jump_targets({}, 0x1010, local).empty());
	assert(local_jump_targets(tables, 0x1014, local).empty());
	assert((local_jump_targets(tables, 0x1010, local) == std::vector<std::uint32_t>{0x1020, 0x1090}));
	assert((local_jump_targets(tables, 0x1050, local) == std::vector<std::uint32_t>{0x10a0}));
	assert(local_jump_targets(tables, 0x1010, [](auto) { return false; }).empty());
	static_assert(resolve(0) == 0 && resolve(queued) == queued);
	static_assert(resolve(counter | payload) == queued - 1);
	static_assert(publish(0, 0) == 0 && publish(15, 16) == 15);
	static_assert(publish(16, 16) > queued && resolve(publish(16, 16)) == 16);
	static_assert(resolve(publish(payload, 1)) == payload);
	using namespace ppu_wasm_transfer;
	static_assert(!can_enter(0, true, false, 2));
	static_assert(!can_enter(queued, true, false, 2));
	static_assert(!can_enter(counter | 1, true, false, 2));
	static_assert(!can_enter(16, true, true, 2));
	static_assert(!can_enter(16, true, false, 1));
	static_assert(can_enter(16, true, false, 2));
	const ppu_wasm_dispatch_context caller{10, 20};
	assert(can_resume(caller, 0x104, 10, false, false));
	assert(can_resume(caller, 0x200, 19, false, false));
	assert(!can_resume(caller, 0x104, 9, false, false));
	assert(!can_resume(caller, 0x104, 20, false, false));
	assert(!can_resume(caller, 0x104, 10, true, false));
	assert(!can_resume(caller, 0x104, 10, false, true));
	assert(!can_resume(caller, 0x105, 10, false, false));
	assert(!can_resume(caller, 0, 10, false, false));
	assert(!can_resume({}, 0x104, 10, false, false));
	std::atomic<std::uint32_t> entry{counter};
	std::uint32_t shard = 0;
	std::thread writer([&]
	{
		shard = 700000;
		entry.store(publish(shard, 16), std::memory_order_release);
	});
	std::uint32_t raw = 0;
	while ((raw = entry.load(std::memory_order_acquire)) == counter)
		std::this_thread::yield();
	assert((raw & counter) && resolve(raw) == shard);
	// Publication on one worker doesn't install another worker's table.
	assert(!can_enter(raw, true, false, 2));
	assert(!can_enter(resolve(raw), false, false, 2));
	assert(can_enter(resolve(raw), true, false, 2));
	auto old = counter;
	assert(!entry.compare_exchange_strong(old, counter | 1));
	assert(resolve(old) == shard);
	writer.join();
}
