#include "../host/ppu_reservation_store.h"

#include <array>
#include <atomic>
#include <cassert>
#include <cstdint>
#include <thread>

using ppu_reservation::retain_local;
using ppu_reservation::write_line;

int main()
{
	// Model the libfiber free-list push. The link and the head share a
	// 128-byte line. Updating the link cannot invalidate our own LWARX.
	static_assert(retain_local(0x1048, 0x180, false, 0x105c, 4, 0x181));
	static_assert(retain_local(0x1048, 0x180, false, 0x1044, 4, 0x181));
	static_assert(retain_local(0x1048, 0x180, false, 0x1050, 8, 0x181));
	static_assert(!retain_local(0x1048, 0x180, false, 0x1047, 2, 0x181));
	static_assert(!retain_local(0x1048, 0x180, false, 0x104c, 4, 0x181));
	static_assert(!retain_local(0x1048, 0x180, false, 0x107c, 8, 0x181));
	static_assert(!retain_local(0x1048, 0x180, false, 0x1080, 4, 0x181));
	static_assert(!retain_local(0x1048, 0x180, true, 0x105c, 4, 0x181));
	static_assert(!retain_local(0x1048, 0x180, false, 0x105c, 4, 0x201));
	static_assert(!retain_local(0x1048, 0x180, false, 0x105c, 4, 0x182));
	static_assert(!retain_local(0, 0, false, 8, 4, 1));

	// Counter in one halfword, its neighbor in the same CAS doubleword.
	// Before the guard, the adjacent copy made the failed PUTLLC impossible
	// to roll back. The subsequent retry would decrement zero.
	using word = std::array<std::uint8_t, 8>;
	const word initial{0, 1, 4, 8, 0xff, 0xfe, 11, 8};
	auto pending = initial;
	pending[1] = 0;
	const std::array<std::uint8_t, 2> next{0, 1};
	word collision = pending;
	std::memcpy(collision.data() + 4, next.data(), next.size());
	assert(collision != pending && collision[1] == 0);

	// Hold the reservation across that interleaving. The PPU cannot copy
	// until the SPU has restored its provisional change and released bit 6.
	std::atomic<std::uint64_t> line{64};
	word data = pending;
	std::atomic<bool> waiting{false};
	std::thread ppu([&] {
		const auto lock = [&](auto& reservation)
		{
			auto observed = reservation.load();
			assert(observed == 64);
			waiting.store(true);
			waiting.notify_one();
			reservation.wait(observed);
			observed = 0;
			assert(reservation.compare_exchange_strong(observed, 1));
		};
		const auto old = write_line(line, lock, data.data() + 4, next.data(), next.size());
		assert(old == 1);
	});
	waiting.wait(false);
	assert(data == pending);
	data = initial;
	line.store(0);
	line.notify_one();
	ppu.join();
	assert(line.load() == 128);
	assert((data == word{0, 1, 4, 8, 0, 1, 11, 8}));
	// A stale expected version must fail even on an identical second copy.
	const auto acquire = [](auto& res) { res.fetch_add(1); };
	assert(write_line(line, acquire, data.data() + 4, next.data(), next.size()) == 129);
	std::uint64_t stale = 128;
	assert(!line.compare_exchange_strong(stale, 192));
	assert(stale == 256);
}
