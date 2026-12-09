export interface GoPlusFacts {
  isOpenSource: boolean | null;
  isProxy: boolean | null;
  isMintable: boolean | null;
  isHoneypot: boolean | null;
  transferPausable: boolean | null;
  isBlacklisted: boolean | null;
  canTakeBackOwnership: boolean | null;
  hiddenOwner: boolean | null;
  entryTaxPercent: number | null;
  exitTaxPercent: number | null;
  holderCount: number | null;
  top10HolderPercent: number | null;
  ownerAddress: string | null;
}

function asFlag(v: unknown): boolean | null {
  if (v === "1" || v === 1 || v === true) return true;
  if (v === "0" || v === 0 || v === false) return false;
  return null;
}

function asTaxPercent(v: unknown): number | null {
  if (v === undefined || v === null || v === "") return null;
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0) return null;
  return Math.round(n * 10_000) / 100;
}

function asInt(v: unknown): number | null {
  if (v === undefined || v === null || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? Math.round(n) : null;
}

/**
 * Parses the GoPlus v1 token_security JSON payload for a Base token address.
 * Returns null if the response has no entry for the token.
 */
export function parseGoPlusResponse(
  rawText: string,
  tokenAddress: string,
): GoPlusFacts | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object") return null;
  const root = parsed as { code?: number; result?: Record<string, Record<string, unknown>> };
  if (root.code !== 1 || !root.result || typeof root.result !== "object") return null;

  const entry = root.result[tokenAddress.toLowerCase()];
  if (!entry || typeof entry !== "object") return null;

  let top10HolderPercent: number | null = null;
  if (Array.isArray(entry.holders) && entry.holders.length > 0) {
    const slice = entry.holders.slice(0, 10) as { percent?: string | number }[];
    let sum = 0;
    let valid = 0;
    for (const h of slice) {
      const p = Number(h?.percent);
      if (Number.isFinite(p) && p >= 0) {
        sum += p;
        valid++;
      }
    }
    if (valid > 0) {
      top10HolderPercent = Math.round(sum * 10_000) / 100;
    }
  }

  const ownerRaw = typeof entry.owner_address === "string" && entry.owner_address.length > 0
    ? entry.owner_address
    : null;

  return {
    isOpenSource: asFlag(entry.is_open_source),
    isProxy: asFlag(entry.is_proxy),
    isMintable: asFlag(entry.is_mintable),
    isHoneypot: asFlag(entry.is_honeypot),
    transferPausable: asFlag(entry.transfer_pausable),
    isBlacklisted: asFlag(entry.is_blacklisted),
    canTakeBackOwnership: asFlag(entry.can_take_back_ownership),
    hiddenOwner: asFlag(entry.hidden_owner),
    entryTaxPercent: asTaxPercent(entry.buy_tax),
    exitTaxPercent: asTaxPercent(entry.sell_tax),
    holderCount: asInt(entry.holder_count),
    top10HolderPercent,
    ownerAddress: ownerRaw,
  };
}
