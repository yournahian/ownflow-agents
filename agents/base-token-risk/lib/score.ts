import type { BytecodeAnalysis } from "./bytecode.js";
import type { GoPlusFacts } from "./goplus.js";

export type RiskGrade = "A" | "B" | "C" | "D" | "F";

export interface ScoreInput {
  bytecode: BytecodeAnalysis;
  ownerAddress: string | null;
  ownerRenounced: boolean | null;
  isPaused: boolean | null;
  totalLiquidityUsd: number;
  minLiquidityUsd: number;
  goplus: GoPlusFacts | null;
}

export interface ScoreResult {
  score: number;
  grade: RiskGrade;
  flags: string[];
}

/**
 * Computes a deterministic rule-based score (0-100) and letter grade (A-F)
 * strictly from observed onchain contract properties, DEX liquidity, and GoPlus facts.
 */
export function computeRiskScore(input: ScoreInput): ScoreResult {
  let score = 100;
  const flags: string[] = [];
  const { bytecode, ownerRenounced, isPaused, totalLiquidityUsd, minLiquidityUsd, goplus } = input;

  const isHoneypot = goplus?.isHoneypot === true;
  if (isHoneypot) {
    score -= 60;
    flags.push("GoPlus security check flagged this contract as a honeypot.");
  }

  if (isPaused === true) {
    score -= 25;
    flags.push("Contract paused() currently returns true (transfers halted).");
  }

  const maxTax = Math.max(goplus?.entryTaxPercent ?? 0, goplus?.exitTaxPercent ?? 0);
  if (maxTax > 5) {
    score -= 25;
    flags.push(`Reported transfer tax is ${maxTax}% (above 5%).`);
  } else if (maxTax > 1) {
    score -= 10;
    flags.push(`Reported transfer tax is ${maxTax}% (above 1%).`);
  }

  if (bytecode.isProxy || goplus?.isProxy === true) {
    score -= 15;
    flags.push("Upgradeable proxy pattern detected (implementation logic can be changed).");
  }

  if (bytecode.hasMintSelector || goplus?.isMintable === true) {
    score -= 15;
    flags.push("Mint capability detected in contract bytecode or security metadata.");
  }

  if (bytecode.hasBlacklistSelector || goplus?.isBlacklisted === true) {
    score -= 15;
    flags.push("Address blacklist or freeze capability detected.");
  }

  if (bytecode.hasPauseSelector || goplus?.transferPausable === true) {
    score -= 10;
    flags.push("Transfer pause capability detected.");
  }

  if (bytecode.hasFeeControlSelector) {
    score -= 10;
    flags.push("Fee or tax modification selector detected in bytecode.");
  }

  if (ownerRenounced === false || goplus?.hiddenOwner === true || goplus?.canTakeBackOwnership === true) {
    score -= 10;
    if (goplus?.hiddenOwner === true) {
      flags.push("Hidden owner privilege reported by GoPlus.");
    } else if (goplus?.canTakeBackOwnership === true) {
      flags.push("Contract can reclaim ownership after renouncing.");
    } else {
      flags.push("Contract has an active (non-renounced) owner address.");
    }
  }

  if (goplus?.isOpenSource === false) {
    score -= 20;
    flags.push("Contract source code is not verified as open source.");
  }

  if (totalLiquidityUsd === 0) {
    score -= 30;
    flags.push("No Uniswap v3 or Aerodrome liquidity found against WETH or USDC on Base.");
  } else if (minLiquidityUsd > 0 && totalLiquidityUsd < minLiquidityUsd) {
    score -= 20;
    flags.push(
      `Total Base DEX quote-side liquidity ($${totalLiquidityUsd.toLocaleString("en-US")}) is below the $${minLiquidityUsd.toLocaleString("en-US")} threshold.`,
    );
  }

  if (goplus?.top10HolderPercent !== null && goplus?.top10HolderPercent !== undefined && goplus.top10HolderPercent > 50) {
    score -= 15;
    flags.push(`Top 10 holders hold ${goplus.top10HolderPercent}% of token supply.`);
  }

  const clamped = Math.max(0, Math.min(100, isHoneypot ? Math.min(score, 20) : score));

  let grade: RiskGrade;
  if (clamped >= 85) grade = "A";
  else if (clamped >= 70) grade = "B";
  else if (clamped >= 50) grade = "C";
  else if (clamped >= 30) grade = "D";
  else grade = "F";

  if (flags.length === 0) {
    flags.push("No automated risk indicators triggered under the configured thresholds.");
  }

  return { score: clamped, grade, flags };
}
