#include <rsx/rsx.h>
#include <stdint.h>
#include <sys/systime.h>
#include <sys/thread.h>
#include "ps3-dispatch-fixture.h"

// Save after six flips and restore for at least 24. The first child has
// exited but is still joinable, and the second child owns its old TLS slot.
extern s32 sysThreadCreateEx(sys_ppu_thread_t*, const u32*, void*, s32, u64, u64, const char*);
static unsigned char io_buffer[(2 << 20) - 1];
static u32 allocation;
struct child { u32 tls, release; };
static struct child first = {0, 1}, owner, probe = {0, 1};

static void thread_main(void* arg)
{
	struct child* child = arg;
	u64 tls;
	__asm__("mr %0,13" : "=r"(tls));
	__atomic_store_n(&child->tls, (u32)tls, __ATOMIC_RELEASE);
	while (!__atomic_load_n(&child->release, __ATOMIC_ACQUIRE))
		sysUsleep(1000);
	sysThreadExit(tls);
}

static sys_ppu_thread_t start(struct child* child)
{
	const u64* callback = (const u64*)(uintptr_t)thread_main;
	u32 entry[] = {(u32)callback[0], (u32)callback[1]};
	sys_ppu_thread_t id;
	check("RPCS3-DISPATCH/1 FAIL create\n",
		sysThreadCreateEx(&id, entry, child, 1000, 0x4000, THREAD_JOINABLE, "memory-checkpoint"), 0);
	while (!__atomic_load_n(&child->tls, __ATOMIC_ACQUIRE))
		sysUsleep(1000);
	return id;
}

static void join_child(sys_ppu_thread_t id, struct child* child)
{
	u64 status = 0;
	__atomic_store_n(&child->release, 1, __ATOMIC_RELEASE);
	check("RPCS3-DISPATCH/1 FAIL join\n", sysThreadJoin(id, &status), 0);
	check("RPCS3-DISPATCH/1 FAIL exit-status\n", (u32)status, child->tls);
}

void fixture_main(void)
{
	gcmContextData* context = 0;
	const uintptr_t base = ((uintptr_t)io_buffer + 0xfffff) & ~(uintptr_t)0xfffff;
	check("RPCS3-DISPATCH/1 FAIL gcm-init\n", gcmInitBody(&context, 0x10000, 1 << 20, (void*)base), 0);
	check("RPCS3-DISPATCH/1 FAIL gcm-buffer\n", gcmSetDisplayBuffer(0, 0, 256, 64, 64), 0);

	// sys_memory_allocate, SYS_MEMORY_PAGE_SIZE_1M. This is a shared VM
	// block, unlike the preallocated executable, stack and video ranges.
	lv2syscall3(348, 1 << 20, 0x400, (u64)(uintptr_t)&allocation);
	check("RPCS3-DISPATCH/1 FAIL memory-allocate\n", allocation != 0, 1);
	volatile u32* words = (volatile u32*)(uintptr_t)allocation;
	words[0] = 0x13579bdf;
	words[0x3ffff] = 0x2468ace0;

	const sys_ppu_thread_t old = start(&first);
	sys_ppu_thread_t active;
	for (;;)
	{
		owner = (struct child){0, 0};
		active = start(&owner);
		if (owner.tls == first.tls) break;
		join_child(active, &owner);
	}

	for (u32 flip = 0;; ++flip)
	{
		check("RPCS3-DISPATCH/1 FAIL first-word\n", words[0], 0x13579bdf);
		check("RPCS3-DISPATCH/1 FAIL last-word\n", words[0x3ffff], 0x2468ace0);
		if (flip == 100)
		{
			const sys_ppu_thread_t third = start(&probe);
			check("RPCS3-DISPATCH/1 FAIL live-slot-reallocated\n", probe.tls != owner.tls, 1);
			join_child(third, &probe);
			join_child(old, &first);
			join_child(active, &owner);
			write_line("RPCS3-DISPATCH/1 PASS memory-checkpoint\n");
		}
		gcmResetFlipStatus();
		check("RPCS3-DISPATCH/1 FAIL gcm-flip\n", gcmSetFlip(context, 0), 0);
		rsxFlushBuffer(context);
		while (gcmGetFlipStatus() != 0) sysUsleep(1000);
	}
}
