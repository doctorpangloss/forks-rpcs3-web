#include <arpa/inet.h>
#include <net/net.h>
#include <net/netdb.h>
#include <rsx/rsx.h>
#include <stdint.h>
#include <sys/systime.h>
#include <sysmodule/sysmodule.h>
#include "ps3-dispatch-fixture.h"

static char network_memory[128 * 1024] __attribute__((aligned(128)));
static unsigned char io_buffer[(2 << 20) - 1];

void fixture_main(void)
{
	gcmContextData* context = 0;
	const uintptr_t base = ((uintptr_t)io_buffer + 0xfffff) & ~(uintptr_t)0xfffff;
	check("RPCS3-DISPATCH/1 FAIL gcm-init\n", gcmInitBody(&context, 0x10000, 1 << 20, (void*)base), 0);
	check("RPCS3-DISPATCH/1 FAIL gcm-buffer\n", gcmSetDisplayBuffer(0, 0, 256, 64, 64), 0);
	check("RPCS3-DISPATCH/1 FAIL net-load\n", sysModuleLoad(SYSMODULE_NET), 0);

	// Enter a second generation. A restore that merely sets an initialized
	// bit will clear the per-thread TLS data below on the first call.
	netInitParam param = {(u32)(uintptr_t)network_memory, sizeof(network_memory), 1};
	check("RPCS3-DISPATCH/1 FAIL net-init\n", netInitializeNetworkEx(&param), 0);
	check("RPCS3-DISPATCH/1 FAIL net-finalize\n", netFinalizeNetwork(), 0);
	check("RPCS3-DISPATCH/1 FAIL net-reinit\n", netInitializeNetworkEx(&param), 0);
	const void* result = netGetHostByName("127.0.0.1");
	check("RPCS3-DISPATCH/1 FAIL resolver\n", result != 0, 1);
	const struct in_addr address = {0x7f000001};
	char* text = inet_ntoa(address);
	check("RPCS3-DISPATCH/1 FAIL ipv4-buffer\n", text != 0, 1);
	check("RPCS3-DISPATCH/1 FAIL resolver-initial-error\n", netGetHostByName("") == 0, 1);

	for (;;)
	{
		// An already initialized library must reject exclusive initialization.
		check("RPCS3-DISPATCH/1 FAIL net-generation\n", netInitializeNetworkEx(&param), 0x80010210);
		check("RPCS3-DISPATCH/1 FAIL net-errno\n", net_h_errno, HOST_NOT_FOUND);
		check("RPCS3-DISPATCH/1 FAIL net-tls\n", text[0], '1');
		check("RPCS3-DISPATCH/1 FAIL resolver-owner\n", netGetHostByName("127.0.0.1") == result, 1);
		check("RPCS3-DISPATCH/1 FAIL resolver-error\n", netGetHostByName("") == 0, 1);
		gcmResetFlipStatus();
		check("RPCS3-DISPATCH/1 FAIL gcm-flip\n", gcmSetFlip(context, 0), 0);
		rsxFlushBuffer(context);
		while (gcmGetFlipStatus() != 0)
			sysUsleep(1000);
	}
}
