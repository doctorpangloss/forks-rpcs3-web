#pragma once

#include <llvm/IR/IRBuilder.h>
#include <llvm/IR/IntrinsicsWebAssembly.h>
#include <llvm/IR/Module.h>

namespace wasm_codegen
{
	// Wasm has no scalar byte-reverse instruction. Independent LD/STD
	// runs can use the vector shuffle unit while the integer pipeline
	// computes effective addresses. Keep isolated swaps and i32 scalar.
	// Transform only the value, never combine or reorder memory operations.
	inline unsigned lower_ppu_wide_swaps(llvm::Module& module)
	{
		auto& ctx = module.getContext();
		auto* lanes = llvm::FixedVectorType::get(llvm::Type::getInt64Ty(ctx), 2);
		auto* bytes = llvm::FixedVectorType::get(llvm::Type::getInt8Ty(ctx), 16);
		const uint8_t reverse[] = {7,6,5,4,3,2,1,0,15,14,13,12,11,10,9,8};
		auto* mask = llvm::ConstantDataVector::get(ctx, llvm::ArrayRef<uint8_t>(reverse));
		unsigned changed = 0;
		for (auto& function : module)
		for (auto& block : function)
		{
			llvm::SmallVector<llvm::CallInst*, 16> swaps;
			for (auto& inst : block)
			{
				auto* swap = llvm::dyn_cast<llvm::CallInst>(&inst);
				if (!swap || swap->getIntrinsicID() != llvm::Intrinsic::bswap || !swap->getType()->isIntegerTy(64)) continue;
				const auto* load = llvm::dyn_cast<llvm::CallInst>(swap->getArgOperand(0));
				const auto* store = swap->hasOneUse() ? llvm::dyn_cast<llvm::CallInst>(*swap->user_begin()) : nullptr;
				if ((load && load->getCalledFunction() && load->getCalledFunction()->getName() == "rpcs3_web_vm_read64_raw") ||
					(store && store->getCalledFunction() && store->getCalledFunction()->getName() == "rpcs3_web_vm_write64_raw"))
					swaps.push_back(swap);
			}
			if (swaps.size() < 3) continue;
			auto* intrinsic = llvm::Intrinsic::getOrInsertDeclaration(&module, llvm::Intrinsic::wasm_swizzle);
			for (auto* swap : swaps)
			{
				llvm::IRBuilder<> ir(swap);
				auto* value = ir.CreateInsertElement(llvm::Constant::getNullValue(lanes), swap->getArgOperand(0), ir.getInt32(0));
				auto* reversed = ir.CreateCall(intrinsic, {ir.CreateBitCast(value, bytes), mask});
				swap->replaceAllUsesWith(ir.CreateExtractElement(ir.CreateBitCast(reversed, lanes), ir.getInt32(0)));
				swap->eraseFromParent();
				++changed;
			}
		}
		return changed;
	}

	// Express unary byte permutations directly. WebKit's ARM64 BBQ shuffle
	// lowering otherwise reserves adjacent registers for a two-input TBL.
	// Keep this opt-in: other engines/tiers can optimize the shuffle themselves.
	inline unsigned lower_unary_byte_shuffles(llvm::Module& module)
	{
		unsigned changed = 0;
		for (auto& function : module)
			for (auto& block : function)
				for (auto it = block.begin(); it != block.end();)
				{
					auto* shuffle = llvm::dyn_cast<llvm::ShuffleVectorInst>(&*it++);
					if (!shuffle || shuffle->getType() != llvm::FixedVectorType::get(llvm::Type::getInt8Ty(module.getContext()), 16)) continue;
					if (shuffle->getOperand(0)->getType() != shuffle->getType()) continue;
					llvm::Value* input = nullptr;
					llvm::SmallVector<llvm::Constant*, 16> indices;
					bool valid = true;
					for (const int index : shuffle->getShuffleMask())
					{
						if (index < 0) { indices.push_back(llvm::ConstantInt::get(llvm::Type::getInt8Ty(module.getContext()), 255)); continue; }
						auto* source = shuffle->getOperand(index / 16);
						if (input && input != source) { valid = false; break; }
						input = source;
						indices.push_back(llvm::ConstantInt::get(llvm::Type::getInt8Ty(module.getContext()), index % 16));
					}
					if (!valid || !input) continue;
					llvm::IRBuilder<> builder(shuffle);
					auto* intrinsic = llvm::Intrinsic::getOrInsertDeclaration(&module, llvm::Intrinsic::wasm_swizzle);
					auto* result = builder.CreateCall(intrinsic, {input, llvm::ConstantVector::get(indices)});
					shuffle->replaceAllUsesWith(result);
					shuffle->eraseFromParent();
					++changed;
				}
		return changed;
	}
}
