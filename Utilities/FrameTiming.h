#pragma once

#include <array>
#include <atomic>
#include <chrono>
#include <cstdint>
#include <functional>
#include <mutex>
#include <utility>
#include <vector>
#include "FramePipeline.h"

namespace utils::frame_timing
{
	// RSX-thread wall-time scopes, not GPU timestamps or CPU accounting. Each
	// sample owns the phases completed since the preceding guest flip.
	// `draw` is the umbrella over end(); its sub-scopes partition the whole
	// clause-loop body plus the preamble and tail so nothing in end() stays
	// unclassified.
	enum class phase : unsigned { submit, present, limiter, fifo_idle, draw, draw_setup, draw_textures, draw_program, draw_clause, draw_vertex, draw_uniform, draw_bind, draw_encode, draw_end,
		submit_uploads, submit_commands, semaphore_wait, fifo_empty, fifo_spin, fifo_nop, flip_semaphore_wait,
		semaphore_notified_wait, semaphore_timeout_wait, semaphore_ready_after_timeout,
		fifo_put_wait, fifo_command_wait, fifo_notified_wait, fifo_ready_after_timeout, flip_vblank_wait,
		blit_readback_wait, blit_readback_copy, blit_upload, submit_finish, submit_queue,
		blit_prior_queue, blit_copy_and_map, blit_map_unresolved_queue, count };
	inline constexpr std::array<const char*, static_cast<unsigned>(phase::count)> phase_names{
		"submit", "present", "limiter", "fifoIdle", "draw", "drawSetup", "drawTextures", "drawProgram", "drawClause", "drawVertex", "drawUniform", "drawBind", "drawEncode", "drawEnd",
		"submitUploads", "submitCommands", "semaphoreWait", "fifoEmpty", "fifoSpin", "fifoNop", "flipSemaphoreWait",
		"semaphoreNotifiedWait", "semaphoreTimeoutWait", "semaphoreReadyAfterTimeout",
		"fifoPutWait", "fifoCommandWait", "fifoNotifiedWait", "fifoReadyAfterTimeout", "flipVblankWait",
		"blitReadbackWait", "blitReadbackCopy", "blitUpload", "submitFinish", "submitQueue",
		"blitPriorQueue", "blitCopyAndMap", "blitMapUnresolvedQueue"};
	using phase_times = std::array<double, static_cast<unsigned>(phase::count)>;
	inline phase_times pending_phases{};
	enum class fifo_idle_reason { running, empty, spin, nop };
	inline fifo_idle_reason fifo_idle = fifo_idle_reason::running;
	inline double fifo_since = 0;

	struct semaphore_stall
	{
		std::uint32_t address = 0;
		double duration_us = 0;
		double started_us = 0;
	};
	// A shorter dependency can sit on every frame while a different wait
	// wins the longest-wait statistic. Keep bounded spans for CPU attribution.
	struct semaphore_stalls
	{
		std::array<semaphore_stall, 6> longest{};
		std::uint32_t omitted = 0;

		void record(semaphore_stall stall)
		{
			if (!(stall.duration_us > 0)) return;
			for (auto& slot : longest)
			{
				if (slot.duration_us < stall.duration_us)
				{
					std::swap(stall, slot);
					if (stall.duration_us == 0) return;
				}
			}
			++omitted;
		}
	};
	inline semaphore_stalls pending_semaphores{};

	struct sample
	{
		std::uint32_t frame;
		double time_us;
		phase_times phases_us{};
		semaphore_stalls semaphores{};
		std::uint64_t vblank_count = 0;
		std::uint32_t draw_calls = 0;
	};

	inline std::atomic<bool> enabled{false};
	inline std::atomic<bool> waits_only{false};
	inline std::atomic<bool> readback_probe{false};
	inline std::mutex mutex;
	inline std::vector<sample> samples;
	inline std::uint32_t frame = 0;
	inline std::uint32_t dropped = 0;
	inline std::uint32_t capture_frame = 0;
	inline std::uint32_t probe_frame = 0;
	inline std::function<void()> probe;

#ifdef RPCS3_WEB
	extern "C" double rpcs3_web_frame_clock_us();
#endif

	inline double now_us()
	{
#ifdef RPCS3_WEB
		return rpcs3_web_frame_clock_us();
#else
		return std::chrono::duration<double, std::micro>(std::chrono::steady_clock::now().time_since_epoch()).count();
#endif
	}

	inline bool detailed_enabled()
	{
		return enabled.load(std::memory_order_relaxed) && !waits_only.load(std::memory_order_relaxed);
	}

	inline void add_phase_us(phase kind, double elapsed)
	{
		if (enabled.load(std::memory_order_relaxed)) pending_phases[static_cast<unsigned>(kind)] += elapsed;
	}

	inline void account_fifo_idle(double time)
	{
		if (fifo_idle != fifo_idle_reason::running)
		{
			const auto elapsed = time - fifo_since;
			pending_phases[static_cast<unsigned>(phase::fifo_idle)] += elapsed;
			const auto reason = fifo_idle == fifo_idle_reason::empty ? phase::fifo_empty :
				fifo_idle == fifo_idle_reason::spin ? phase::fifo_spin : phase::fifo_nop;
			pending_phases[static_cast<unsigned>(reason)] += elapsed;
			if (pipeline::enabled()) pipeline::record({phase_names[static_cast<unsigned>(reason)], 0, fifo_since, time, 0, 0, 0});
		}
		fifo_since = time;
	}

	inline void set_fifo_idle(fifo_idle_reason idle)
	{
		if (!enabled.load(std::memory_order_relaxed) || idle == fifo_idle) return;
		account_fifo_idle(now_us());
		fifo_idle = idle;
	}

	class phase_scope
	{
		phase kind;
		bool active;
		double started;
	public:
		explicit phase_scope(phase value, bool measure = true)
			: kind(value), active(measure && enabled.load(std::memory_order_relaxed)), started(active ? now_us() : 0) {}
		phase_scope(const phase_scope&) = delete;
		phase_scope& operator=(const phase_scope&) = delete;
		// Close one stage and begin the next with a single clock read. Locals may
		// remain alive across stage boundaries (uploads feed subsequent bindings).
		void next(phase value)
		{
			if (active)
			{
				const double time = now_us();
				add_phase_us(kind, time - started);
				started = time;
			}
			kind = value;
		}
		~phase_scope()
		{
			if (!active) return;
			const auto end = now_us();
			add_phase_us(kind, end - started);
			if (pipeline::enabled())
				pipeline::record({phase_names[static_cast<unsigned>(kind)], 0, started, end, 0, 0, 0});
		}
	};

	class semaphore_scope
	{
		const std::uint32_t address;
		const std::uint32_t expected;
		const bool active;
		const double started;
	public:
		explicit semaphore_scope(std::uint32_t addr, std::uint32_t value)
			: address(addr), expected(value), active(enabled.load(std::memory_order_relaxed)), started(active ? now_us() : 0) {}
		semaphore_scope(const semaphore_scope&) = delete;
		semaphore_scope& operator=(const semaphore_scope&) = delete;
		~semaphore_scope()
		{
			if (!active) return;
			const double elapsed = now_us() - started;
			add_phase_us(phase::semaphore_wait, elapsed);
			pending_semaphores.record({address, elapsed, started});
			if (pipeline::enabled()) pipeline::record({"semaphore", 0, started, started + elapsed, address, expected, 0});
		}
	};

	// Enable before boot; the RSX thread is the sole producer.
	inline void start(std::uint32_t capture_at = 0, std::uint32_t probe_at = 0, std::function<void()> on_probe = {})
	{
		std::lock_guard lock(mutex);
		samples.clear();
		samples.reserve(60'000);
		frame = dropped = 0;
		pending_phases = {};
		pending_semaphores = {};
		fifo_idle = fifo_idle_reason::running;
		fifo_since = 0;
		capture_frame = capture_at;
		probe_frame = probe_at;
		probe = std::move(on_probe);
		enabled.store(true, std::memory_order_release);
	}

	// Only note_flip reads these bounds during runtime. Keep them under its
	// lock and reject any window whose first interval has already started.
	inline bool arm_pipeline(std::uint32_t first, std::uint32_t last)
	{
		std::lock_guard lock(mutex);
		if (!pipeline::configured() || pipeline::first || first <= frame + 1 || last < first)
			return false;
		pipeline::first = first;
		pipeline::last = last;
		return true;
	}

	inline void set_probe(std::uint32_t at_frame, std::function<void()> on_probe)
	{
		std::lock_guard lock(mutex);
		probe_frame = at_frame;
		probe = std::move(on_probe);
	}

	// Return a one-shot capture request after the configured guest flip.
	inline bool note_flip(std::uint64_t vblank_count, std::uint32_t draw_calls = 0)
	{
		if (!enabled.load(std::memory_order_acquire)) return false;
		const double time = now_us();
		std::function<void()> on_probe;
		bool capture_requested;
		{
			std::lock_guard lock(mutex);
			account_fifo_idle(time);
			++frame;
			if (pipeline::first)
				pipeline::active.store(frame >= pipeline::first - 1 && frame < pipeline::last, std::memory_order_release);
			if (samples.size() < 60'000) samples.push_back({frame, time, pending_phases, pending_semaphores, vblank_count, draw_calls});
			else ++dropped;
			pending_phases = {};
			pending_semaphores = {};
			if (frame == probe_frame)
				on_probe = std::move(probe);
			capture_requested = capture_frame != 0 && frame == capture_frame;
		}
		if (on_probe)
			on_probe();
		return capture_requested;
	}

	inline std::uint32_t position()
	{
		std::lock_guard lock(mutex);
		return frame;
	}

	struct batch
	{
		std::vector<sample> frames;
		std::uint32_t dropped;
	};

	inline batch drain()
	{
		std::lock_guard lock(mutex);
		batch result{samples, dropped};
		samples.clear();
		return result;
	}
}
