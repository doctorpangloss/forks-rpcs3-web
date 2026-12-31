#pragma once

#include <cstdint>

namespace spu_mlaa
{
	// ABI of the in-place, four-byte pixel job. The low nibble holds
	// the participant count, the high nibble the current participant.
	struct service_job
	{
		std::uint32_t input, output, sync, lock, extent, control;

		constexpr bool supported() const
		{
			const auto participants = control & 15;
			return input && input == output && !(input & 15) && sync && lock && sync != lock &&
				!((sync | lock) & 127) && extent == (1280u << 16 | 720) &&
				control >> 8 == (5120u << 8 | 1) && ((control >> 4) & 15) < participants;
		}
	};
}
