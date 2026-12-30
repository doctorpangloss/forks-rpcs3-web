#pragma once

#include <algorithm>
#include <array>
#include <atomic>
#include <cstring>
#include <mutex>
#include <vector>

// Diagnostic AOT stores only. Index by guest address so unrelated writes to
// stacks and other allocations cannot evict the history of the failing object.
class ppu_store_history
{
public:
	struct store
	{
		u64 sequence;
		u64 raw;
		u32 address;
		u32 instruction;
		u32 thread;
		u32 size;
		u32 lsa;
	};
	static constexpr u32 line_bytes = 128;
	static constexpr u32 max_bytes = 0x01000000;
	static constexpr u32 depth = 16;

	bool init(u32 base, u32 size, u32 reg)
	{
		if (!size || size > max_bytes || (base | size) % line_bytes || static_cast<u64>(base) + size > 0x100000000ull ||
			reg >= 32 || !m_lines.empty())
			return false;
		m_base = base;
		m_size = size;
		m_reg = reg;
		m_lines.resize(size / line_bytes);
		return true;
	}

	// Configured once before creating the emulation threads.
	u32 reg() const { return m_reg; }
	bool enabled() const { return m_size != 0; }
	u64 marker() { return m_sequence.fetch_add(1, std::memory_order_relaxed); }
	bool contains(u32 address) const { return address - m_base < m_size; }

	void record(u32 address, u32 size, u64 raw, u32 pc, u32 thread)
	{
		if (!size) return;
		const u32 end = address + size - 1;
		if (!contains(address) && !contains(end))
			return;
		const store entry{marker(), raw, address, pc, thread, size, ~0u};
		insert(address, entry);
		if (address / line_bytes != end / line_bytes)
			insert(end, entry);
	}

	void record_put(u32 address, u32 lsa, u32 size, const u8* bytes, u32 pc, u32 thread)
	{
		const u64 begin = address < m_base ? m_base : address;
		const u64 end = std::min<u64>(u64{address} + size, u64{m_base} + m_size);
		if (begin >= end) return;
		u64 prefix = 0;
		std::memcpy(&prefix, bytes, std::min<u32>(size, sizeof(prefix)));
		const store entry{marker(), prefix, address, pc, thread, size, lsa};
		for (u64 line = begin & ~u64{line_bytes - 1}; line < end; line += line_bytes)
			insert(static_cast<u32>(line), entry);
	}

	template <typename Visitor>
	void visit(u32 address, Visitor visitor)
	{
		if (!contains(address)) return;
		const u32 index = (address - m_base) / line_bytes;
		line copy;
		{
			std::lock_guard lock(m_locks[index % m_locks.size()]);
			copy = m_lines[index];
		}
		for (u64 i = copy.count > depth ? copy.count - depth : 0; i < copy.count; ++i)
			visitor(copy.writes[i % depth]);
	}

private:
	struct line
	{
		std::array<store, depth> writes{};
		u64 count = 0;
	};
	void insert(u32 address, const store& entry)
	{
		if (!contains(address)) return;
		const u32 index = (address - m_base) / line_bytes;
		std::lock_guard lock(m_locks[index % m_locks.size()]);
		auto& slot = m_lines[index];
		slot.writes[slot.count++ % depth] = entry;
	}
	u32 m_base = 0;
	u32 m_size = 0;
	u32 m_reg = 0;
	std::atomic<u64> m_sequence{0};
	std::array<std::mutex, 256> m_locks{};
	std::vector<line> m_lines;
};
