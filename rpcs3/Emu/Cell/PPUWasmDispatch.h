#pragma once
#include <cstdint>

// Shared second-tier dispatch word. A generated tail call may only use a
// positive index below bit 31. Entries past the preallocated prefix must
// first return to the worker's dispatcher to grow and populate its own table.
// The exact queued marker has no payload and is never a table entry.
namespace ppu_wasm_slot
{
	inline constexpr std::uint32_t counter = 0x8000'0000;
	inline constexpr std::uint32_t queued = 0xc000'0000;
	inline constexpr std::uint32_t payload = ~queued;

	constexpr std::uint32_t publish(std::uint32_t index, std::uint32_t direct_limit)
	{
		return index && index >= direct_limit ? queued | index : index;
	}

	constexpr std::uint32_t resolve(std::uint32_t word)
	{
		return word > queued ? word & payload : word;
	}
}

// Optional fourth argument of a Wasm PPU block. Native translation keeps its memory-base ABI.
// The dispatcher owns this context for the entire compiled chain. A zero/absent span means
// return to the dispatcher; a target within the span belongs to this same Wasm instance.
struct ppu_wasm_dispatch_context
{
	std::uint32_t table_begin = 0;
	std::uint32_t table_end = 0;

	// Updated by generated code at every guest LR write. Keeping this in the
	// dispatch context makes a bad return address attributable to the block that
	// wrote it, including when the writer and epilogue are in different modules.
	std::uint32_t lr_write_pc = 0;
	std::uint32_t lr_write_value = 0;

	// Updated by generated code at every guest GPR11 write. The failure path at
	// 0x34b3c consumes GPR11 before it writes CTR, so LR provenance alone cannot
	// identify where the null object entered the compiled chain.
	std::uint32_t gpr11_write_pc = 0;
	std::uint32_t gpr11_write_value = 0;

	bool contains(std::uint32_t index) const
	{
		return index >= table_begin && index < table_end;
	}
};
static_assert(sizeof(ppu_wasm_dispatch_context) == 24);

// A firmware call switches instances with an ordinary Wasm call. Only
// return_call_indirect inside the original compiled instance is allowed
// afterwards. A globally published lazy slot is not proof of local placement.
namespace ppu_wasm_transfer
{
	constexpr bool can_enter(std::uint32_t index, bool placed, bool hook, std::uint32_t remaining)
	{
		return remaining >= 2 && index && index < ppu_wasm_slot::counter && placed && !hook;
	}

	inline bool can_resume(const ppu_wasm_dispatch_context& caller, std::uint32_t pc,
		std::uint32_t bundled, bool hook, bool pending)
	{
		return pc && !(pc & 3) && bundled && bundled < ppu_wasm_slot::counter &&
			caller.contains(bundled) && !hook && !pending;
	}
}
