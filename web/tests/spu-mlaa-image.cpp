#include "rpcs3/Emu/Cell/SPUMLAAImage.h"

extern "C" int compare(const unsigned char* a, const unsigned char* b, unsigned size)
{
#define MATCH(n) case n: return spu_mlaa::same_image<n>(a, b)
	switch (size)
	{
		MATCH(0);
		MATCH(1);
		MATCH(15);
		MATCH(16);
		MATCH(17);
		MATCH(31);
		MATCH(32);
		MATCH(63);
		MATCH(64);
		MATCH(65);
		MATCH(112);
		MATCH(0x4f5c - 0x4dc0);
		MATCH(0x4a0);
		MATCH(0x9064 - 0x8610);
	}
#undef MATCH
	return -1;
}
