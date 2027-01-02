#include "rpcs3/Emu/Cell/Modules/SpursKernel2.h"

extern "C" uint32_t idle_action(spurs_policy::kernel2_context* context)
{
	return static_cast<uint32_t>(spurs_policy::kernel2_idle(*context));
}

extern "C" uint64_t select_workload(spurs_policy::kernel2_context* context, bool poll, bool scalar, uint64_t* tail)
{
	const auto result = scalar ? spurs_policy::select_kernel2<spurs_policy::kernel2_rank_scalar>(*context, poll)
	                           : spurs_policy::select_kernel2(*context, poll);
	*tail = result.tail;
	return result.value();
}

extern "C" uint64_t prepare_workload(spurs_policy::kernel2_context* context, bool poll, uint64_t* tail)
{
	const auto result = spurs_policy::prepare_kernel2(*context, poll);
	*tail = result.tail;
	return result.value();
}

extern "C" void commit_workload(spurs_policy::kernel2_context* context, bool poll, uint64_t result)
{
	spurs_policy::commit_kernel2(*context, poll, {uint32_t(result >> 32), uint32_t(result)});
}
