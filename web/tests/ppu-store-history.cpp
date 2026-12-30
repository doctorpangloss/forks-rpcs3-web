#include <cassert>
#include <cstdint>
#include <set>
#include <thread>
using u8 = std::uint8_t;
using u32 = std::uint32_t;
using u64 = std::uint64_t;
#include "../host/ppu_store_history.h"

int main()
{
	ppu_store_history h;
	assert(!h.init(1, 128, 0) && !h.init(0, 128, 32));
	assert(!h.init(0xffff'ff80, 256, 0));
	assert(h.init(0x1000, 512, 11) && h.reg() == 11);
	assert(!h.init(0, 128, 0));
	const auto records = [&](u32 address)
	{
		std::vector<ppu_store_history::store> found;
		h.visit(address, [&](const auto& entry) { found.push_back(entry); });
		return found;
	};
	h.record(0xffe, 4, 1, 4, 7);
	h.record(0x107e, 4, 2, 8, 7);
	h.record(0x1080, 0, 3, 12, 7);
	assert(records(0xfff).empty() && records(0x1000).size() == 2);
	assert(records(0x1080).size() == 1 && records(0x1080)[0].raw == 2);
	std::array<u8, 896> bytes{};
	bytes[0] = 0x3b;
	h.record_put(0xf00, 0x80, bytes.size(), bytes.data(), 16, 9);
	auto first = records(0x1000).back();
	auto last = records(0x11ff).back();
	assert(first.sequence == last.sequence && first.lsa == 0x80 && first.instruction == 16);
	assert(records(0x1200).empty());
	std::vector<std::thread> workers;
	for (u32 id = 0; id < 8; ++id)
		workers.emplace_back([&, id]
		{
			for (u32 i = 0; i < 1024; ++i) h.record(0x1100, 8, id, 20, id);
		});
	for (auto& worker : workers) worker.join();
	const auto recent = records(0x1100);
	assert(recent.size() == h.depth);
	std::set<u64> sequence;
	for (const auto& entry : recent)
	{
		assert(entry.raw == entry.thread && entry.instruction == 20);
		assert(sequence.insert(entry.sequence).second);
	}
	assert(records(0x1000).back().sequence == first.sequence);
}
