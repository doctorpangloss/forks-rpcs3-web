#include "rpcs3/Emu/Memory/WebDmaPage.h"

#include <array>
#include <cassert>
#include <thread>

namespace page = vm::web_dma_page;
using word = std::uint64_t;
using state = std::atomic<word>;
using read_lines = page::line_access<word, true>;
using write_lines = page::line_access<word, false>;

int main()
{
	constexpr word reservation = 1u << 12;
	std::array<state, 3> pages{};
	auto& s = pages[1];
	{
		state stamp{};
		unsigned copies = 0;
		const auto copy = [&] { copies++; };
		assert(page::try_get(stamp, copy));
		assert(page::try_put(stamp));
		assert(!page::try_get(stamp, copy));
		page::end_put(stamp);
		stamp += reservation;
		assert(!page::try_get(stamp, copy));
		stamp -= reservation;
		{
			write_lines writer(&stamp, 1);
			assert(!page::try_get(stamp, copy));
		}
		assert(copies == 1);
		// A complete PUT between the two checks must force replay even
		// though both checks see an unlocked page.
		assert(!page::try_get(stamp, [&] {
			assert(page::try_put(stamp));
			page::end_put(stamp);
		}));
		assert(page::try_get(stamp, copy));
		assert(copies == 2);
	}
	{
		read_lines empty(pages.data() + 3, 0);
		read_lines reader(pages.data(), 2);
		assert(!page::try_put(pages[0]));
		assert(!page::try_put(s));
		assert(page::try_put(pages[2]));
		assert(!page::try_put(pages[2]));
		page::end_put(pages[2]);
		{
			write_lines writer(&s, 2);
			assert(s.load() == 2);
			assert(!page::try_put(s));
		}
		assert(s.load() == page::epoch + 1);
	}
	assert(!pages[0].load());
	assert(s.load() == page::epoch);
	assert(pages[2].load() == 2 * page::epoch);

	// Reproduce a GET reaching the line table halfway through a PUT.
	// Neither a line stamp nor a fast-path pre-check by itself can protect it.
	for (bool reserve : {false, true})
	{
		std::array<word, 16> data{};
		std::atomic<bool> consumed{};
		const auto epoch = s.load();
		assert(page::try_put(s));
		data[0] = 17;
		std::thread consumer([&] {
			assert(!page::try_get(s, [] { assert(false); }));
			auto check = [&] {
				assert(data[0] == 17 && data[15] == 81);
				assert(!page::try_put(s));
				consumed.store(true);
			};
			if (reserve)
			{
				const auto previous = s.fetch_add(reservation);
				page::wait_for_put(s, previous);
				check();
				s.fetch_sub(reservation);
			}
			else
			{
				read_lines get(&s, 1);
				check();
			}
		});
		while (!(s.load() & (reserve ? reservation : page::shared_mask)))
			std::this_thread::yield();
		assert(!consumed.load());
		data[15] = 81;
		page::end_put(s);
		consumer.join();
		assert(consumed.load());
		assert(s.load() == epoch + page::epoch);
	}
	s.store(reservation);
	assert(!page::try_put(s));
	s.store(word{0} - page::epoch);
	assert(page::try_put(s));
	page::end_put(s);
	assert(s.load() == 0);

	// A failed multi-page claim must unwind exactly the acquired prefix.
	pages[2].store(reservation + page::epoch);
	assert(!page::try_put_range(pages.data(), 3));
	assert(!pages[0].load() && !pages[1].load());
	assert(pages[2].load() == reservation + page::epoch);
	pages[2].store(0);
	assert(page::try_put_range(pages.data(), 3));
	for (auto& p : pages)
	{
		assert(p.load() == page::exclusive);
		page::end_put(p);
	}
	s.store(0);

	// No successful PUT may overlap a line user in either direction.
	std::atomic<int> owners{};
	std::array<std::thread, 6> workers;
	for (auto& worker : workers)
		worker = std::thread([&] {
			for (int pass = 0; pass < 10000; ++pass)
			{
				if (page::try_put(s))
				{
					assert(!owners.exchange(-1));
					assert(owners.exchange(0) == -1);
					page::end_put(s);
				}
				else
				{
					write_lines locked(&s, 1);
					assert(owners.fetch_add(1) >= 0);
					assert(owners.fetch_sub(1) > 0);
				}
			}
		});
	for (auto& worker : workers)
		worker.join();
	assert(!owners.load());
	assert(s.load() == 60000 * page::epoch);
}
