#include "util/atomic.hpp"
#include "util/web_reservation_wait.hpp"
#include "util/web_wait.hpp"

#include <cassert>
#include <thread>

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
	std::thread one(waiter), two(waiter);
	while (woken != 2) flag.notify_all();
	flag.store(1);
	flag.notify_all();
	one.join();
	two.join();
	assert(returned == 2);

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
