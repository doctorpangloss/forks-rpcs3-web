#pragma once

#include <cstdint>
#include <cstring>

namespace ppu_reservation
{
	// A failed SPU line update can restore both the old data and the old
	// timestamp. Sampling that timestamp twice would accept transient data
	// in this case. Hold one shared reference, without advancing the version
	// or invalidating an outstanding reservation on a successful read.
	template <class Reservation, class Acquire>
	std::uint64_t read_line(Reservation& reservation, Acquire acquire, void* dst,
		const void* src, std::uint32_t size)
	{
		acquire(reservation);
		std::memcpy(dst, src, size);
		return reservation.fetch_sub(1);
	}

	// The shared count occupies bits 0..5. One shared owner must remain
	// present for the entire copy. Other plain stores can proceed while the
	// unique PUTLLC owner has to retry.
	template <class Reservation, class Acquire>
	std::uint64_t write_line(Reservation& reservation, Acquire acquire, void* dst,
		const void* src, std::uint32_t size)
	{
		acquire(reservation);
		std::memcpy(dst, src, size);
		return reservation.fetch_add(127);
	}

	// Web LWARX/LDARX track the aligned doubleword. A normal store by the
	// same PPU elsewhere in this line may occur between LWARX and STWCX
	// (e.g. linking a list node before publishing the new head). Advance the
	// local observation only if the writer was alone and still had its exact
	// version. No intervening commit may be forgiven, even after an ABA.
	constexpr bool retain_local(std::uint32_t reserved, std::uint64_t stamp, bool full_line,
		std::uint32_t destination, std::uint32_t size, std::uint64_t before_release)
	{
		if (!reserved || full_line || !size || size > 128 || ((reserved ^ destination) & ~127u) ||
			(destination & 127) + size > 128 || before_release != stamp + 1)
			return false;
		const auto word = reserved & 0x78u;
		const auto start = destination & 127;
		return start + size <= word || start >= word + 8;
	}
}
