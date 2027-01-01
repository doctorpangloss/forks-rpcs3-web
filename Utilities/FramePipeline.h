#pragma once

#include <array>
#include <atomic>
#include <cstdint>
#include <memory>
#include <vector>

namespace utils::frame_timing
{
	inline double now_us();

	// Each worker has a single-producer queue. Only the runtime worker drains
	// them. Events retain absolute times even if a scope crosses several flips.
	namespace pipeline
	{
		using word = std::uint32_t;
		struct event
		{
			const char* name;
			word thread;
			double begin, end;
			word key, value, site;
		};
		struct alignas(64) lane
		{
			std::atomic<word> head{0}, tail{0};
			std::array<event, 1024> records;
		};
		inline std::unique_ptr<std::array<lane, 64>> lanes;
		inline std::atomic<word> allocated{0}, dropped{0};
		inline std::atomic<bool> active{false};
		inline word first = 0, last = 0;

		// Allocate lanes before boot. An empty window reserves hooks for a
		// replay whose first and last RSX flips aren't known until playback.
		inline void configure(word start, word stop)
		{
			if (!lanes) lanes = std::make_unique<std::array<lane, 64>>();
			first = start;
			last = stop;
			active.store(start == 1, std::memory_order_release);
		}
		inline bool configured() { return static_cast<bool>(lanes); }
		inline bool enabled() { return active.load(std::memory_order_relaxed); }

		inline void record(event sample)
		{
			if (!enabled()) return;
			static thread_local const word id = allocated.fetch_add(1, std::memory_order_relaxed);
			if (id < lanes->size())
			{
				auto& queue = (*lanes)[id];
				const word next = queue.head.load(std::memory_order_relaxed);
				if (next - queue.tail.load(std::memory_order_acquire) < queue.records.size())
				{
					queue.records[next % queue.records.size()] = sample;
					queue.head.store(next + 1, std::memory_order_release);
					return;
				}
			}
			dropped.fetch_add(1, std::memory_order_relaxed);
		}

		inline void mark(const char* name, word thread, word key, word value = 0, word site = 0)
		{
			if (!enabled()) return;
			const double time = now_us();
			record({name, thread, time, time, key, value, site});
		}

		struct scope
		{
			event sample;
			const double threshold;
			scope(const char* name, word thread, word key, word value = 0, word site = 0, double threshold_us = 0)
				: sample{name, thread, enabled() ? now_us() : 0, 0, key, value, site}, threshold(threshold_us) {}
			scope(const scope&) = delete;
			// Long-running producers can straddle either end of the profile.
			// Publish completed portions while the ring is active. Never infer
			// time before the first observation or charge a short span twice.
			void checkpoint(word next_key)
			{
				if (!enabled()) return;
				const double time = now_us();
				if (sample.begin)
				{
					if (time - sample.begin < threshold) return;
					sample.end = time;
					record(sample);
				}
				sample.begin = time;
				sample.key = next_key;
			}
			~scope()
			{
				if (!sample.begin) return;
				sample.end = now_us();
				if (sample.end - sample.begin >= threshold) record(sample);
			}
		};

		inline std::vector<event> drain()
		{
			std::vector<event> result;
			if (!lanes) return result;
			for (auto& queue : *lanes)
			{
				auto pos = queue.tail.load(std::memory_order_relaxed);
				const auto end = queue.head.load(std::memory_order_acquire);
				if (end == pos) continue;
				for (; pos != end; ++pos)
					result.push_back(queue.records[pos % queue.records.size()]);
				queue.tail.store(end, std::memory_order_release);
			}
			return result;
		}
	}
}
