// Build a tiny guest with exactly the PPU lifter's raw memory ABI. The Node
// test compiles the transformed IR for wasm64 and calls the exports in V8.
#include "Utilities/WasmCallPolicy.h"
#include <llvm/IR/Verifier.h>

int main()
{
	llvm::LLVMContext ctx;
	llvm::Module m("ppu-memory", ctx);
	m.setTargetTriple(llvm::Triple("wasm64-unknown-unknown"));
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

	if (wasm_codegen::preserve_ordered_vm_reads(m) != 4 ||
		wasm_codegen::inline_vm_reads(m, true) != 6 || wasm_codegen::inline_vm_writes(m, true) != 5 ||
		m.getGlobalVariable("__rpcs3_guest_flat_base") || wide->size() != 1)
		return 1;
	for (const char* table : {"__rpcs3_guest_pages", "__rpcs3_guest_write_pages"})
	{
		auto* g = m.getGlobalVariable(table);
		if (!g) return 2;
		g->setInitializer(llvm::Constant::getNullValue(g->getValueType()));
	}
	if (llvm::verifyModule(m, &llvm::errs())) return 3;
	m.print(llvm::outs(), nullptr);
}
