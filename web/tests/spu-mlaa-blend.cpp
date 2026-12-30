#include "rpcs3/Emu/Cell/SPUMLAABlend.h"

extern "C" unsigned apply(unsigned char* ls, unsigned descriptor, unsigned count, unsigned masks, const unsigned* fractions)
{
	spu_mlaa::primary_rows rows;
	if (!spu_mlaa::primary_inputs(ls, descriptor, count, masks, rows)) return 0;
	spu_mlaa::blend_primary(ls, count, rows, ls + rows.a, ls + rows.b, fractions);
	return count;
}
