#include "tools/recomp/ModuleDescriptor.h"
#include <cassert>

int main()
{
	for (const bool lis : {true, false})
	{
		ps3recomp::ModuleDescriptor desc;
		auto& text = desc.segments.emplace_back();
		text.vaddr = 0x4000;
		text.memsz = 32;
		const auto emit = [&](uint32_t insn)
		{
			for (const unsigned shift : {24, 16, 8, 0})
				text.data.push_back(static_cast<uint8_t>(insn >> shift));
		};
		if (lis)
			emit(0x3d800043); // lis r12,0x43
		else
		{
			emit(0x39800000);
			emit(0x658c0043);
		}
		emit(0x818c8010); // lwz r12,-32752(r12)
		for (const auto word : {0xf8410028u, 0x800c0000u, 0x804c0004u, 0x7c0903a6u, 0x4e800420u})
			emit(word);
		auto& stub = desc.stubs.emplace_back();
		stub.stub_pc = text.vaddr;
		stub.faddr = 0x438010; // Would be selected by zero extension.
		assert(desc.materialize_sce_stubs(true).empty());
		stub.faddr = 0x428010;
		const auto stubs = desc.materialize_sce_stubs(true);
		assert(stubs.size() == 1 && stubs[0].faddr == stub.faddr);
		text.data.back() |= 1; // bctrl must execute its own return sequence.
		assert(desc.materialize_sce_stubs(true).empty());
	}
}
