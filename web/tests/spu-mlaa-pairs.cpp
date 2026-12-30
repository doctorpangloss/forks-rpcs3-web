#include "../../rpcs3/Emu/Cell/SPUMLAAPairs.h"
#include <algorithm>
#include <array>
#include <cassert>
#include <cstdio>
#include <fstream>
#include <string>
#include <vector>

using namespace spu_mlaa;

static bool check_call(const std::string& name)
{
	std::vector<byte> data(ls_size * 2);
	std::array<byte, 4096> regs;
	std::ifstream file(name, std::ios::binary);
	std::ifstream registers(name + ".gpr", std::ios::binary);
	if (!file.read(reinterpret_cast<char*>(data.data()), data.size()) ||
		!registers.read(reinterpret_cast<char*>(regs.data()), regs.size()))
		return false;
	const auto reg = [&](word n)
	{
		const byte* p = regs.data() + 16 * n + 12;
		return word{p[0]} | word{p[1]} << 8 | word{p[2]} << 16 | word{p[3]} << 24;
	};
	const byte* lane = regs.data() + 11 * 16 + 8;
	const word width_lane1 = word{lane[0]} | word{lane[1]} << 8 | word{lane[2]} << 16 | word{lane[3]} << 24;
	const pair_input args{{reg(3), reg(4), reg(5), reg(6)}, reg(7), reg(8), reg(9), reg(10), reg(11), width_lane1};
	pair_output output;
	if (!pair_edges(data.data(), args, output))
	{
		std::fprintf(stderr, "%s unsupported lane/steps=%08x\n", name.c_str(), args.lane_and_steps);
		return false;
	}
	std::copy_n(output.data.begin(), output.count * 16, data.begin() + args.output);
	const auto end = data.begin() + ls_size;
	const auto mismatch = std::mismatch(data.begin(), end, end);
	const bool match = mismatch.first == end && args.output + output.count * 16 == reg(128 + 3);
	if (!match)
	{
		std::fprintf(stderr, "%s differ at LS=%05zx got=%02x expected=%02x count=%u expected=%u\n", name.c_str(),
			mismatch.first - data.begin(), mismatch.first == end ? 0 : *mismatch.first,
			mismatch.first == end ? 0 : *mismatch.second, output.count, (reg(131) - args.output) / 16);
	}
	return match;
}

int main(int argc, char** argv)
{
	std::vector<byte> ls(ls_size);
	pair_input in{{0, 16, 32, 48}, 64, 128, 0, 1, 16, 16};
	pair_output out;
	// At the first column the left sample wraps to lane three of the
	// first vector. An unmatched endpoint on a complete run weighs 0.5.
	write16(ls.data() + 28, 0x8000);
	assert(pair_edges(ls.data(), in, out));
	assert(out.count == 1 && read16(out.data.data()) == 0 && read16(out.data.data() + 8) == 0x8000);
	assert(read16(out.data.data() + 2) == 0xffff && read16(out.data.data() + 10) == 0);
	in.output = ls_size - 16;
	assert(pair_edges(ls.data(), in, out));
	in.output += 16;
	assert(!pair_edges(ls.data(), in, out));
	in.output = 128;
	in.lane_and_steps = 0;
	assert(!pair_edges(ls.data(), in, out));
	in.lane_and_steps = 0x04000001;
	assert(!pair_edges(ls.data(), in, out));
	in.lane_and_steps = 0x03000001;
	write16(ls.data() + in.candidates + 12, 16);
	assert(!pair_edges(ls.data(), in, out));
	write16(ls.data() + in.candidates + 12, 12);
	assert(pair_edges(ls.data(), in, out));
	write16(ls.data() + in.candidates + 14, 1);
	assert(!pair_edges(ls.data(), in, out));
	int matched = 0;
	for (int i = 1; i < argc; ++i)
		matched += check_call(argv[i]);
	std::printf("SPU MLAA pairs matched %d/%d complete LS images and output pointers\n", matched, argc - 1);
	return matched != argc - 1;
}
