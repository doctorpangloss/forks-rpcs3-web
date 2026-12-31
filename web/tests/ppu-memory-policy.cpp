// Build a tiny guest with exactly the PPU lifter's raw memory ABI. The Node
// test compiles the transformed IR for wasm64 and calls the exports in V8.
#include "Utilities/WasmCallPolicy.h"
#include "Utilities/WasmSimdPolicy.h"
#include <llvm/IR/Verifier.h>

// Exercise the actual paged-memory lowering with the register count of a
// large non-leaf routine. Each iteration stores a different set of values
// and returns the checksum of all reloaded registers to the next iteration.
static int stack_benchmark(llvm::Module& m, unsigned mode)
{
	llvm::IRBuilder<> b(m.getContext());
	auto* ea = b.getInt32Ty();
	auto* i64 = b.getInt64Ty();
	auto* f = llvm::Function::Create(llvm::FunctionType::get(i64, {ea, ea, i64}, false),
		llvm::GlobalValue::ExternalLinkage, "stack", m);
	auto* start = llvm::BasicBlock::Create(m.getContext(), "start", f);
	auto* loop = llvm::BasicBlock::Create(m.getContext(), "loop", f);
	auto* end = llvm::BasicBlock::Create(m.getContext(), "end", f);
	auto store = m.getOrInsertFunction("rpcs3_web_vm_write64_raw", b.getVoidTy(), ea, i64);
	auto load = m.getOrInsertFunction("rpcs3_web_vm_read64_raw", i64, ea);
	auto* swap = llvm::Intrinsic::getOrInsertDeclaration(&m, llvm::Intrinsic::bswap, {i64});
	b.SetInsertPoint(start);
	b.CreateBr(loop);
	b.SetInsertPoint(loop);
	auto* i = b.CreatePHI(ea, 2);
	auto* seed = b.CreatePHI(i64, 2);
	i->addIncoming(f->getArg(1), start);
	seed->addIncoming(f->getArg(2), start);
	auto* sp = b.CreateAdd(f->getArg(0), b.CreateAnd(b.CreateShl(i, 7), 2047));
	const auto addr = [&](unsigned j) { return b.CreateAdd(sp, b.getInt32(j * 8)); };
	for (unsigned j = 0; j < 14; ++j)
	{
		auto* value = b.CreateAdd(seed, b.getInt64(j * 0x101010101010101ull));
		b.CreateCall(store, {addr(j), b.CreateCall(swap, {value})});
	}
	llvm::Value* sum = seed;
	for (unsigned j = 0; j < 14; ++j)
	{
		auto* raw = b.CreateCall(load, {addr(j)});
		sum = b.CreateAdd(sum, b.CreateCall(swap, {raw}));
	}
	auto* left = b.CreateSub(i, b.getInt32(1));
	i->addIncoming(left, loop);
	seed->addIncoming(sum, loop);
	b.CreateCondBr(b.CreateIsNull(left), end, loop);
	b.SetInsertPoint(end);
	b.CreateRet(sum);

	uint32_t grouped = 0;
	if ((mode & 1) && wasm_codegen::lower_ppu_wide_swaps(m) != 28) return 6;
	if (wasm_codegen::inline_vm_reads(m, true, mode & 2 ? &grouped : nullptr) != 14 ||
		wasm_codegen::inline_vm_writes(m, true) != 14 || grouped != (mode & 2 ? 14u : 0u)) return 7;
	return 0;
}

static int memory_fixture(llvm::Module& m)
{
	auto& ctx = m.getContext();
	llvm::IRBuilder<> b(ctx);
	auto* ea = b.getInt32Ty();
	auto* i64 = b.getInt64Ty();
	const auto function = [&](const char* name, llvm::Type* ret, std::initializer_list<llvm::Type*> args)
	{
		auto* f = llvm::Function::Create(llvm::FunctionType::get(ret, args, false),
			llvm::GlobalValue::ExternalLinkage, name, m);
		b.SetInsertPoint(llvm::BasicBlock::Create(ctx, "entry", f));
		return f;
	};
	for (unsigned bits : {8, 16, 32, 64})
	{
		auto* t = b.getIntNTy(bits);
		const std::string read = "read" + std::to_string(bits);
		const std::string write = "write" + std::to_string(bits);
		auto* r = function(read.c_str(), t, {ea});
		auto get = m.getOrInsertFunction("rpcs3_web_vm_" + read + "_raw", t, ea);
		b.CreateRet(b.CreateCall(get, {r->getArg(0)}));
		auto* ordered = function(("ordered" + std::to_string(bits)).c_str(), t, {ea});
		auto* cursor = b.CreateCall(get, {ordered->getArg(0)});
		b.CreateFence(llvm::AtomicOrdering::SequentiallyConsistent);
		b.CreateRet(cursor);
		auto* w = function(write.c_str(), b.getVoidTy(), {ea, t});
		auto put = m.getOrInsertFunction("rpcs3_web_vm_" + write + "_raw", b.getVoidTy(), ea, t);
		b.CreateCall(put, {w->getArg(0), w->getArg(1)});
		b.CreateRetVoid();
	}
	auto* w = function("write128", b.getVoidTy(), {ea, i64, i64});
	b.CreateCall(m.getOrInsertFunction("rpcs3_web_vm_write128_parts", b.getVoidTy(), ea, i64, i64),
		{w->getArg(0), w->getArg(1), w->getArg(2)});
	b.CreateRetVoid();

	// One large function with individually small scalar and vector store
	// lists must not exhaust the guard budget of either neighbour.
	auto* wide = function("wide", b.getVoidTy(), {ea});
	for (unsigned i = 0; i <= wasm_codegen::max_guarded_vm_sites_per_kind; ++i)
	{
		auto* address = wide->getArg(0);
		auto* value = b.CreateCall(m.getFunction("rpcs3_web_vm_read32_raw"), {address});
		if (i % 2)
			b.CreateCall(m.getFunction("rpcs3_web_vm_write128_parts"), {address, b.CreateZExt(value, i64), b.getInt64(i)});
		else
			b.CreateCall(m.getFunction("rpcs3_web_vm_write32_raw"), {address, b.CreateAdd(value, b.getInt32(i))});
	}
	b.CreateRetVoid();

	auto* r = function("readLane", i64, {ea, ea});
	auto* read64 = m.getFunction("rpcs3_web_vm_read64_raw");
	auto* lo = b.CreateCall(read64, {r->getArg(0)});
	auto* hi = b.CreateCall(read64, {b.CreateAdd(r->getArg(0), b.getInt32(8))});
	auto* pair = b.CreateOr(b.CreateZExt(lo, b.getInt128Ty()), b.CreateShl(b.CreateZExt(hi, b.getInt128Ty()), 64));
	auto* lanes = b.CreateBitCast(pair, llvm::FixedVectorType::get(i64, 2));
	b.CreateRet(b.CreateExtractElement(lanes, r->getArg(1)));

	auto* swap64 = llvm::Intrinsic::getOrInsertDeclaration(&m, llvm::Intrinsic::bswap, {i64});
	auto* save = function("save", b.getVoidTy(), {ea, i64, i64, i64});
	for (unsigned i = 0; i < 3; ++i)
	{
		auto* raw = b.CreateCall(swap64, {save->getArg(i + 1)});
		b.CreateCall(m.getFunction("rpcs3_web_vm_write64_raw"), {b.CreateAdd(save->getArg(0), b.getInt32(8 * i)), raw});
	}
	b.CreateRetVoid();
	auto* restore = function("restore", i64, {ea});
	llvm::Value* sum = b.getInt64(0);
	for (unsigned i = 0; i < 3; ++i)
	{
		auto* raw = b.CreateCall(read64, {b.CreateAdd(restore->getArg(0), b.getInt32(8 * i))});
		sum = b.CreateAdd(sum, b.CreateCall(swap64, {raw}));
	}
	b.CreateRet(sum);
	auto* isolated = function("isolated", i64, {ea});
	b.CreateRet(b.CreateCall(swap64, {b.CreateCall(read64, {isolated->getArg(0)})}));
	if (wasm_codegen::lower_ppu_wide_swaps(m) != 6 || wasm_codegen::lower_ppu_wide_swaps(m) != 0)
		return 4;
	auto* triplet = function("triplet", ea, {ea});
	const auto read32 = [&](int n) {
		return b.CreateCall(m.getFunction("rpcs3_web_vm_read32_raw"), {b.CreateAdd(triplet->getArg(0), b.getInt32(n))});
	};
	auto* second = read32(0);
	auto* first = read32(-4);
	auto* third = read32(4);
	b.CreateRet(b.CreateAdd(b.CreateSub(second, first), third));
	// Mix widths and signed displacements like a stack frame. A second
	// worker can revoke and republish the page between individual stores.
	auto* scatter = function("scatter", b.getVoidTy(), {i64});
	const auto store = [&](int displacement, unsigned width, uint64_t value)
	{
		auto* addr = b.CreateTrunc(b.CreateAdd(scatter->getArg(0), b.getInt64(displacement)), ea);
		b.CreateCall(m.getFunction("rpcs3_web_vm_write" + std::to_string(width) + "_raw"),
			{addr, b.getIntN(width, value)});
	};
	auto interleave = m.getOrInsertFunction("interleave", b.getVoidTy());
	store(0, 32, 0x12345678);
	b.CreateCall(interleave);
	store(-4, 16, 0x3344);
	b.CreateCall(interleave);
	store(8, 64, 0x100000001ull);
	store(4, 8, 0x55);
	b.CreateRetVoid();
	uint32_t grouped = 0;
	if (wasm_codegen::preserve_ordered_vm_reads(m) != 4 ||
		wasm_codegen::inline_vm_reads(m, true, &grouped) != 13 || wasm_codegen::inline_vm_writes(m, true) != 12 ||
		m.getGlobalVariable("__rpcs3_guest_flat_base") || wide->size() != 1)
		return 1;
	if (grouped != 6)
	{
		llvm::errs() << "expected 6 grouped reads, got " << grouped << "\n";
		return 5;
	}
	return 0;
}

int main(int argc, char** argv)
{
	llvm::LLVMContext ctx;
	llvm::Module m("ppu-memory", ctx);
	m.setTargetTriple(llvm::Triple("wasm64-unknown-unknown"));
	if (argc == 3 && llvm::StringRef(argv[1]) == "--benchmark")
	{
		unsigned mode = 0;
		if (llvm::StringRef(argv[2]).getAsInteger(10, mode) || mode > 3) return 8;
		if (const int error = stack_benchmark(m, mode)) return error;
	}
	else
	{
		if (argc != 1) return 8;
		if (const int error = memory_fixture(m)) return error;
	}
	for (const char* table : {"__rpcs3_guest_pages", "__rpcs3_guest_write_pages"})
	{
		auto* g = m.getGlobalVariable(table);
		if (!g) return 2;
		g->setInitializer(llvm::Constant::getNullValue(g->getValueType()));
	}
	if (llvm::verifyModule(m, &llvm::errs())) return 3;
	m.print(llvm::outs(), nullptr);
}
