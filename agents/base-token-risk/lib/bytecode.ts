import { getAddress, toFunctionSelector, type Address, type Hex } from "viem";
import type { BaseReader } from "../../_lib/base-chain/reader.js";

/** EIP-1967 standard implementation slot: bytes32(uint256(keccak256('eip1967.proxy.implementation')) - 1) */
const EIP1967_IMPL_SLOT =
  "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc" as Hex;

/** EIP-1967 beacon slot: bytes32(uint256(keccak256('eip1967.proxy.beacon')) - 1) */
const EIP1967_BEACON_SLOT =
  "0xa3f0ad74e5423aebfd80d3ef4346578335a9a72aeaee59ff6cb3582b35133d50" as Hex;

const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";

const SELECTOR_GROUPS = {
  mint: [
    "mint(address,uint256)",
    "mint(uint256)",
    "mintTo(address,uint256)",
  ],
  pause: [
    "pause()",
    "unpause()",
    "setPaused(bool)",
  ],
  blacklist: [
    "blacklist(address)",
    "addBlackList(address)",
    "addToBlacklist(address)",
    "setBlacklist(address,bool)",
    "freeze(address)",
    "blockAddress(address)",
  ],
  feeControl: [
    "setFee(uint256)",
    "setTax(uint256)",
    "setFees(uint256,uint256)",
    "setTransferFee(uint256)",
    "updateFee(uint256)",
  ],
} as const;

export interface BytecodeAnalysis {
  codeSizeBytes: number;
  isProxy: boolean;
  implementationAddress: string | null;
  hasMintSelector: boolean;
  hasPauseSelector: boolean;
  hasBlacklistSelector: boolean;
  hasFeeControlSelector: boolean;
}

function addressFromSlot(slotHex: Hex | undefined): Address | null {
  if (!slotHex || slotHex.length !== 66) return null;
  const candidate = `0x${slotHex.slice(26)}`;
  if (candidate.toLowerCase() === ZERO_ADDRESS) return null;
  try {
    return getAddress(candidate);
  } catch {
    return null;
  }
}

function hasAnySelector(bytecodeLower: string, signatures: readonly string[]): boolean {
  for (const sig of signatures) {
    const selector = toFunctionSelector(sig).slice(2).toLowerCase();
    // Standard Solidity dispatcher uses PUSH4 (0x63) followed by the 4-byte selector
    if (bytecodeLower.includes(`63${selector}`)) return true;
  }
  return false;
}

/**
 * Inspects contract bytecode and EIP-1967 storage slots for proxy upgradeability
 * and privileged ERC-20 function selectors.
 */
export async function analyzeBytecode(
  reader: BaseReader,
  token: Address,
  code: Hex,
): Promise<BytecodeAnalysis> {
  const codeLower = code.toLowerCase();
  const codeSizeBytes = Math.max(0, (code.length - 2) / 2);

  // Check EIP-1167 minimal proxy prefix (363d3d373d3d3d363d73<20-byte-addr>5af43d82803e903d91602b57fd5bf3)
  let implementation: Address | null = null;
  let isProxy = false;

  if (codeLower.startsWith("0x363d3d373d3d3d363d73") && codeLower.length >= 62) {
    isProxy = true;
    try {
      implementation = getAddress(`0x${codeLower.slice(22, 62)}`);
    } catch {
      implementation = null;
    }
  }

  if (!isProxy) {
    const [implSlot, beaconSlot] = await Promise.all([
      reader.getStorageAt(token, EIP1967_IMPL_SLOT).catch(() => undefined),
      reader.getStorageAt(token, EIP1967_BEACON_SLOT).catch(() => undefined),
    ]);
    const implAddr = addressFromSlot(implSlot);
    const beaconAddr = addressFromSlot(beaconSlot);
    if (implAddr) {
      isProxy = true;
      implementation = implAddr;
    } else if (beaconAddr) {
      isProxy = true;
    }
  }

  // If proxy with known implementation, scan the implementation bytecode for selectors
  let targetCodeLower = codeLower;
  if (implementation) {
    const implCode = await reader.getCode(implementation).catch(() => undefined);
    if (implCode && implCode.length > 2) {
      targetCodeLower = implCode.toLowerCase();
    }
  }

  return {
    codeSizeBytes,
    isProxy,
    implementationAddress: implementation,
    hasMintSelector: hasAnySelector(targetCodeLower, SELECTOR_GROUPS.mint),
    hasPauseSelector: hasAnySelector(targetCodeLower, SELECTOR_GROUPS.pause),
    hasBlacklistSelector: hasAnySelector(targetCodeLower, SELECTOR_GROUPS.blacklist),
    hasFeeControlSelector: hasAnySelector(targetCodeLower, SELECTOR_GROUPS.feeControl),
  };
}
