#pragma once

#include <atomic>
#include <cstdint>

// Contiguous PUTs bypass the line table. They must be exclusive with
// line-locked transfers, new reservations and each other. The low 12 bits
// of the existing page stamp hold an exclusive bit and a shared count.
// The next 12 bits are long-lived reservation users, the rest an epoch.
namespace vm::web_dma_page
{
	constexpr std::uint64_t exclusive = 1u << 11;
	constexpr std::uint64_t shared_mask = exclusive - 1;
	constexpr std::uint64_t reservation_mask = 0xfffu << 12;
	constexpr std::uint64_t epoch = 1u << 24;

	// The destination is the issuing SPU's private LS. A failed check
	// requires a complete replay through the ordinary line transfer.
	template <typename T, typename Copy>
	inline bool try_get(const std::atomic<T>& state, Copy&& copy) noexcept
	{
		const T before = state.load(std::memory_order_acquire);
		if (before & (exclusive | shared_mask | reservation_mask)) return false;
		copy();
		std::atomic_thread_fence(std::memory_order_acquire);
		return state.load(std::memory_order_acquire) == before;
	}

	template <typename T>
	inline bool try_put(std::atomic<T>& state) noexcept
	{
		T observed = state.load(std::memory_order_relaxed);
		return !(observed & (exclusive | shared_mask | reservation_mask)) &&
			state.compare_exchange_strong(observed, observed | exclusive, std::memory_order_acquire, std::memory_order_relaxed);
	}

	template <typename T>
	inline void end_put(std::atomic<T>& state) noexcept
	{
		state.fetch_add(epoch - exclusive, std::memory_order_release);
	}

	template <typename T>
	inline bool try_put_range(std::atomic<T>* pages, unsigned count) noexcept
	{
		for (unsigned i = 0; i < count; ++i)
		{
			if (try_put(pages[i]))
				continue;
			// No bytes were published. A reservation or lock acquired while
			// the prefix was held must survive the rollback.
			for (unsigned j = 0; j < i; ++j)
				pages[j].fetch_sub(exclusive, std::memory_order_release);
			return false;
		}
		return true;
	}

	// The caller already blocks new exclusive PUTs by holding a shared or
	// reservation count. An earlier owner performs a bounded memcpy with no
	// guest callbacks or lock acquisition, then publishes its new epoch.
	template <typename T>
	inline void wait_for_put(const std::atomic<T>& state, T previous) noexcept
	{
		if (previous & exclusive) [[unlikely]]
			while (state.load(std::memory_order_acquire) & exclusive) {}
	}

	template <typename T, bool IsGet>
	class line_access
	{
		std::atomic<T>* m_states;
		unsigned m_count;

	public:
		line_access(std::atomic<T>* states, unsigned count) noexcept
			: m_states(states), m_count(count)
		{
			for (unsigned i = 0; i < count; i++)
			{
				auto& state = states[i];
				wait_for_put(state, state.fetch_add(1, std::memory_order_acq_rel));
			}
		}

		line_access(const line_access&) = delete;
		line_access& operator=(const line_access&) = delete;

		~line_access()
		{
			for (unsigned i = 0; i < m_count; i++)
			{
				if constexpr (IsGet)
					m_states[i].fetch_sub(1, std::memory_order_release);
				else
					m_states[i].fetch_add(epoch - 1, std::memory_order_release);
			}
		}
	};
}
