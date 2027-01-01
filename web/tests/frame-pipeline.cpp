#include "Utilities/FrameTiming.h"
#include "rpcs3/Emu/Cell/SPUMLAAService.h"
#include <cassert>
#include <thread>

int main()
{
	using namespace utils::frame_timing;
	start();
	pipeline::configure(2, 4);
	assert(!pipeline::enabled());
	// Enter before the profile and leave after it. Both edges used to
	// discard every slice spanning the window, even across several drains.
	pipeline::scope long_slice("PPU slice", 11, 0x1000);
	long_slice.checkpoint(0x1100);
	note_flip(0);
	assert(pipeline::enabled());
	long_slice.checkpoint(0x1200);
	assert(pipeline::drain().empty());
	long_slice.checkpoint(0x1300);
	const auto first = pipeline::drain();
	assert(first.size() == 1 && first.front().key == 0x1200);
	long_slice.checkpoint(0x1400);
	const auto second = pipeline::drain();
	assert(second.size() == 1 && second.front().key == 0x1300);
	assert(first.front().end == second.front().begin);
	// An independent drain must not truncate a scope which is still open.
	{
		pipeline::scope job("SPU job", 2, 0x1234);
		note_flip(1);
		assert(pipeline::drain().empty());
	}
	auto events = pipeline::drain();
	assert(events.size() == 1 && events.front().end >= events.front().begin);
	std::array<std::thread, 4> writers;
	for (unsigned t = 0; t < writers.size(); t++)
		writers[t] = std::thread([t] {
			for (unsigned n = 0; n < 1500; n++)
				pipeline::mark("worker", t, n);
		});
	for (auto& t : writers) t.join();
	events = pipeline::drain();
	std::array<unsigned, 4> expected{};
	for (const auto& event : events)
		assert(expected.at(event.thread)++ == event.key);
	assert(pipeline::dropped > 0 && events.size() + pipeline::dropped == 6000);
	assert(pipeline::drain().empty());
	{
		semaphore_scope wait(0x2000, 42);
	}
	events = pipeline::drain();
	assert(events.size() == 1 && events.front().key == 0x2000 && events.front().value == 42);
	note_flip(2);
	note_flip(3);
	assert(!pipeline::enabled());
	long_slice.checkpoint(0x1500);
	pipeline::mark("ignored", 1, 42);
	assert(pipeline::drain().empty());

	start();
	pipeline::configure(0, 0);
	note_flip(1);
	assert(pipeline::configured() && !pipeline::enabled());
	assert(!arm_pipeline(2, 4));
	assert(!arm_pipeline(5, 4));
	assert(arm_pipeline(3, 4));
	assert(!arm_pipeline(5, 6));
	note_flip(2);
	assert(pipeline::enabled());
	note_flip(3);
	assert(pipeline::enabled());
	note_flip(4);
	assert(!pipeline::enabled());

	constexpr spu_mlaa::service_job ok{0x10000, 0x10000, 0x2000, 0x2080, 0x050002d0, 0x14000145};
	static_assert(ok.supported());
	for (unsigned participant = 0; participant < 256; participant++)
	{
		auto job = ok;
		job.control = 0x14000100 | participant;
		assert(job.supported() == ((participant >> 4) < (participant & 15)));
	}
	for (auto field : {&spu_mlaa::service_job::input, &spu_mlaa::service_job::output, &spu_mlaa::service_job::sync,
		&spu_mlaa::service_job::lock, &spu_mlaa::service_job::extent, &spu_mlaa::service_job::control})
	{
		auto job = ok;
		job.*field = 0;
		assert(!job.supported());
	}
	auto job = ok;
	job.lock = job.sync;
	assert(!job.supported());
	job = ok;
	job.control ^= 0x800;
	assert(!job.supported());
}
