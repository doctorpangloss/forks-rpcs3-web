#include "util/atomic.hpp"
#include "util/web_reservation_wait.hpp"
#include "util/web_wait.hpp"
#include "Utilities/FrameTiming.h"

#include <cassert>
#include <string_view>
#include <thread>

extern "C" double rpcs3_web_frame_clock_us()
{
	static thread_local double time = 0;
	return ++time;
}

namespace
{
	alignas(128) atomic_t<u32> flag{};
	std::atomic<unsigned> woken{}, returned{};

	void waiter()
	{
		atomic_wait_engine::set_wait_callback([](const void* data, u64 attempt, u64)
		{
			assert(data == &flag);
			if (attempt && web_wait::local[0]) return false;
			return true;
		});
		atomic_wait_engine::set_interruptible_callback([] { return false; });
		flag.wait(0);
		assert(web_wait::local[0] == 1);
		atomic_wait_engine::set_wait_callback(nullptr);
		++woken;
		flag.wait(0);
		assert(flag.load() == 1);
		++returned;
	}
}

int main()
{
	web_wait::enabled = true;
	web_wait::reservations.base.store(reinterpret_cast<std::uintptr_t>(&flag));

	// Require a real wait32 wake in each worker, even if scheduling races
	// the first notify. The second round exercises actual publication.
	namespace pipeline = utils::frame_timing::pipeline;
	pipeline::configure(1, 2);
	std::thread one(waiter), two(waiter);
	unsigned resumed = 0;
	while (woken != 2)
	{
		const web_wait::ready_publication store(11, 128, 3);
		flag.notify_all();
		const auto events = pipeline::drain();
		assert(events.size() == 1);
		const auto& event = events.front();
		assert(std::string_view(event.name) == "PPU ready notify");
		assert(event.thread == 11 && event.key == 128 && event.site == 3);
		assert(event.end - event.begin == 1 && event.value <= 2);
		resumed += event.value;
	}
	assert(resumed >= 2);
	flag.store(1);
	flag.notify_all();
	one.join();
	two.join();
	assert(returned == 2);
	assert(pipeline::drain().empty());
	{
		const web_wait::ready_publication outer(10, 128, 4);
		{
			const web_wait::ready_publication inner(10, 128, 5);
			flag.notify_all();
		}
		flag.notify_all();
	}
	const auto empty = pipeline::drain();
	assert(empty.size() == 2 && empty[0].site == 5 && empty[1].site == 4);
	assert(empty[0].value == 0 && empty[1].value == 0);
	assert(!web_wait::ready_publication::current && !pipeline::dropped);

	// Already published before the initial check.
	flag.wait(0, atomic_wait_timeout{0});
	assert(web_wait::local[1] == 0 && web_wait::local[2] == 0);
	// Publication between the check and the actual wait must not sleep.
	atomic_wait_engine::set_one_time_use_wait_callback([](u64 attempt)
	{
		assert(!attempt);
		flag.store(2);
		flag.notify_all();
		return true;
	});
	flag.wait(1, atomic_wait_timeout{0});
	assert(web_wait::local[1] == 1);
	flag.wait(2, atomic_wait_timeout{0});
	assert(web_wait::local[2] == 1);
}
