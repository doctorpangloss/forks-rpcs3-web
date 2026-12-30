#include "../../host/spu/chain.h"

// Echo the bit patterns without dereferencing them. This exercises both
// pointer arguments above 4 GiB without allocating 4 GiB in the test runner.
static uintptr_t received_thread, received_ls;
static void program(uintptr_t thread, uintptr_t ls, uint64_t)
{
	received_thread = thread;
	received_ls = ls;
}

extern "C" int check_chain_abi()
{
	constexpr uintptr_t thread = static_cast<uintptr_t>(0x1234567823456780ull);
	constexpr uintptr_t ls = static_cast<uintptr_t>(0x456789ab34567890ull);
	const auto target = static_cast<uint32_t>(reinterpret_cast<uintptr_t>(&program));
	uint32_t pc = 0x1000, state = 0;
	uint64_t failure = 0;
	spu_chain_context c{};
	c.pc = reinterpret_cast<uintptr_t>(&pc);
	c.state = reinterpret_cast<uintptr_t>(&state);
	c.failure = reinterpret_cast<uintptr_t>(&failure);
	c.table_begin = c.target = target;
	c.table_end = target + 1;
	c.budget = 1;
	using runner = void (*)(uintptr_t, uintptr_t, uint64_t);
	const runner runners[] = {rpcs3_spu_run_chain, rpcs3_spu_run_chain_wgsl, rpcs3_spu_run_chain_profile};
	for (auto run : runners)
	{
		received_thread = received_ls = 0;
		c.completed = 0;
		run(thread, ls, reinterpret_cast<uintptr_t>(&c));
		if (c.completed != 1 || received_thread != thread || received_ls != ls) return 0;
	}
	return 1;
}
