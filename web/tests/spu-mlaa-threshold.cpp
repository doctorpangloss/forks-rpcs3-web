#include "rpcs3/Emu/Cell/SPUMLAAThreshold.h"

extern "C" unsigned apply(unsigned char* ls, unsigned address, unsigned pixels, unsigned scale, unsigned floor)
{
	const unsigned bytes = spu_mlaa::threshold_bytes(address, pixels);
	if (bytes) spu_mlaa::threshold_tile(ls + address, bytes, scale, floor);
	return bytes;
}
