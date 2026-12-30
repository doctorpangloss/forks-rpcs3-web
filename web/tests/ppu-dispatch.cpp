#include "../../rpcs3/Emu/Cell/PPUWasmDispatch.h"
#include <atomic>
#include <cassert>
#include <thread>

int main()
{
	using namespace ppu_wasm_slot;
	static_assert(resolve(0) == 0 && resolve(queued) == queued);
	static_assert(resolve(counter | payload) == queued - 1);
	static_assert(publish(0, 0) == 0 && publish(15, 16) == 15);
	static_assert(publish(16, 16) > queued && resolve(publish(16, 16)) == 16);
	static_assert(resolve(publish(payload, 1)) == payload);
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
	auto old = counter;
	assert(!entry.compare_exchange_strong(old, counter | 1));
	assert(resolve(old) == shard);
	writer.join();
}
