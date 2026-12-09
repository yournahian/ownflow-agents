import { AgentFailure, defineAgent, s, z } from "@ownflow/agent-sdk";
import { getAddress, parseAbi, type Address } from "viem";
import { analyzeLiquidity } from "../_lib/base-chain/liquidity.js";
import { GOPLUS_API } from "../_lib/base-chain/network.js";
import { decimalString, tokenMeta } from "../_lib/base-chain/pricing.js";
import { BASE_CHAIN_ID, readOne, readerFromClient } from "../_lib/base-chain/reader.js";
import { analyzeBytecode } from "./lib/bytecode.js";
import { parseGoPlusResponse, type GoPlusFacts } from "./lib/goplus.js";
import { computeRiskScore } from "./lib/score.js";

/**
 * Base Token Risk Scanner: inspects any ERC-20 token on Base mainnet for
 * contract upgradeability (EIP-1967/EIP-1167), ownership renounce status,
 * privileged bytecode selectors (mint, pause, blacklist, fee controls),
 * Uniswap v3 and Aerodrome liquidity depth, and GoPlus honeypot/tax/holder
 * security signals. Produces a rule-based grade (A-F). Data only.
 */
const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";

const inspectAbi = parseAbi([
  "function totalSupply() view returns (uint256)",
  "function owner() view returns (address)",
  "function getOwner() view returns (address)",
  "function paused() view returns (bool)",
]);

const poolSchema = z.object({
  dex: z.string(),
  pool: z.string(),
  quote: z.string(),
  tier: z.string(),
  quoteSideUsd: z.number(),
});

export default defineAgent({
  id: "base-token-risk",
  name: "Base Token Risk Scanner",
  description:
    "Scans any ERC-20 token on Base mainnet for proxy upgradeability, ownership status, mint/pause/blacklist selectors, DEX liquidity depth, and GoPlus honeypot and tax signals. Rule-based grade, data only.",
  category: "onchain",
  version: "0.1.0",
  defaultPrice: "0.01",
  cacheTtl: { default: 60, min: 0, max: 600 },
  timeoutMs: 30_000,
  dataSources: [
    "Base mainnet RPC (ERC-20 metadata, bytecode, EIP-1967 slots, owner/paused state, Uniswap v3 and Aerodrome pools)",
    "GoPlus Security API v1 (Base chain honeypot, transfer tax, source verification, and holder concentration)",
  ],
  permissions: {
    rpc: [8453],
    fetch: ["api.gopluslabs.io"],
  },
  options: z.object({
    minLiquidityUsd: s.number({
      label: "Minimum liquidity threshold (USD)",
      help: "Flag tokens whose total Base DEX quote-side liquidity is below this USD amount.",
      min: 0,
      max: 10_000_000,
      default: 10_000,
    }),
    includeGoPlus: s.boolean({
      label: "Include GoPlus security API",
      help: "Query GoPlus public Base security API for honeypot, tax, source verification, and top-holder data.",
      default: true,
    }),
    topPools: s.number({
      label: "Pools to list",
      help: "Maximum number of Base DEX pools to include in the output table.",
      min: 1,
      max: 10,
      integer: true,
      default: 5,
    }),
  }),
  input: z.object({
    token: s.address({
      label: "Token address",
      help: "An ERC-20 token contract address on Base mainnet, e.g. 0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
    }),
  }),
  check: (input) =>
    /^0x0{40}$/i.test(input.token) ? "token must not be the zero address" : null,
  output: z.object({
    token: z.object({
      address: z.string(),
      symbol: z.string(),
      name: z.string().nullable(),
      decimals: z.number(),
      totalSupply: z.string().nullable(),
    }),
    chainId: z.literal(8453),
    block: z.number(),
    grade: z.enum(["A", "B", "C", "D", "F"]),
    score: z.number(),
    flags: z.array(z.string()),
    contract: z.object({
      codeSizeBytes: z.number(),
      isProxy: z.boolean(),
      implementationAddress: z.string().nullable(),
      ownerAddress: z.string().nullable(),
      ownerRenounced: z.boolean().nullable(),
      isPaused: z.boolean().nullable(),
      hasMintSelector: z.boolean(),
      hasPauseSelector: z.boolean(),
      hasBlacklistSelector: z.boolean(),
      hasFeeControlSelector: z.boolean(),
    }),
    security: z.object({
      isOpenSource: z.boolean().nullable(),
      isHoneypot: z.boolean().nullable(),
      isMintable: z.boolean().nullable(),
      isBlacklisted: z.boolean().nullable(),
      transferPausable: z.boolean().nullable(),
      hiddenOwner: z.boolean().nullable(),
      canTakeBackOwnership: z.boolean().nullable(),
      entryTaxPercent: z.number().nullable(),
      exitTaxPercent: z.number().nullable(),
      holderCount: z.number().nullable(),
      top10HolderPercent: z.number().nullable(),
    }),
    liquidity: z.object({
      totalQuoteSideUsd: z.number(),
      poolCount: z.number(),
      topPools: z.array(poolSchema),
    }),
    notes: z.array(z.string()),
    sourcesUnavailable: z.array(z.string()),
  }),
  display: [
    {
      type: "grade",
      title: "Rule-Based Risk Grade",
      grade: "grade",
      score: "score",
      reasons: "flags",
    },
    {
      type: "keyValue",
      title: "Token & Contract Profile",
      items: [
        { label: "Token", path: "token.symbol" },
        { label: "Address", path: "token.address", format: "address" },
        { label: "Total Supply", path: "token.totalSupply" },
        { label: "Proxy / Upgradeable", path: "contract.isProxy", format: "boolean" },
        { label: "Owner Renounced", path: "contract.ownerRenounced", format: "boolean" },
        { label: "Honeypot Flagged", path: "security.isHoneypot", format: "boolean" },
        { label: "Open Source", path: "security.isOpenSource", format: "boolean" },
        { label: "Entry Tax (%)", path: "security.entryTaxPercent", format: "percent" },
        { label: "Exit Tax (%)", path: "security.exitTaxPercent", format: "percent" },
        { label: "Top-10 Holders (%)", path: "security.top10HolderPercent", format: "percent" },
        { label: "DEX Quote Liquidity (USD)", path: "liquidity.totalQuoteSideUsd", format: "usd" },
        { label: "Block", path: "block", format: "number" },
      ],
    },
    {
      type: "table",
      title: "Base DEX Pools",
      rows: "liquidity.topPools",
      columns: [
        { key: "dex", label: "Venue" },
        { key: "quote", label: "Quote" },
        { key: "tier", label: "Fee / Type" },
        { key: "quoteSideUsd", label: "Quote Side (USD)", format: "usd" },
      ],
    },
  ],
  freeTextKeys: ["token"],
  async run(ctx, input) {
    const reader = readerFromClient(ctx.rpc(8453));
    const token = getAddress(input.token.toLowerCase());
    const { minLiquidityUsd, includeGoPlus, topPools } = ctx.options;

    try {
      const [code, block, meta] = await Promise.all([
        reader.getCode(token).catch(() => undefined),
        reader.blockNumber(),
        tokenMeta(reader, token),
      ]);

      if (code === undefined && block === undefined) {
        throw new AgentFailure(
          "Base RPC could not be read",
          "Base mainnet could not be read right now",
        );
      }

      if (code !== undefined && (code === "0x" || code.length <= 2)) {
        throw new AgentFailure(
          "address has no deployed bytecode",
          "that address is not a smart contract on Base",
        );
      }

      if (!meta) {
        throw new AgentFailure(
          "not an ERC-20 token on Base",
          "that contract does not expose standard ERC-20 symbol and decimals on Base",
        );
      }

      const sourcesUnavailable: string[] = [];

      const goPlusPromise: Promise<GoPlusFacts | null> = includeGoPlus
        ? ctx
            .fetch(
              `${GOPLUS_API}/${BASE_CHAIN_ID}?contract_addresses=${token.toLowerCase()}`,
              { accept: "json" },
            )
            .then((res) => {
              if (res.status < 200 || res.status >= 300) {
                sourcesUnavailable.push(`GoPlus API (HTTP ${res.status})`);
                return null;
              }
              const parsed = parseGoPlusResponse(res.text, token);
              if (!parsed) {
                sourcesUnavailable.push("GoPlus API (token not indexed)");
              }
              return parsed;
            })
            .catch(() => {
              sourcesUnavailable.push("GoPlus API (request failed)");
              return null;
            })
        : Promise.resolve(null);

      const [bytecode, totalSupplyRaw, owner1, owner2, pausedVal, liquidity, goplus] =
        await Promise.all([
          analyzeBytecode(reader, token, code ?? "0x"),
          readOne<bigint>(reader, token, inspectAbi, "totalSupply", [], "uint256"),
          readOne<Address>(reader, token, inspectAbi, "owner", [], "address"),
          readOne<Address>(reader, token, inspectAbi, "getOwner", [], "address"),
          readOne<boolean>(reader, token, inspectAbi, "paused", [], "bool"),
          analyzeLiquidity(reader, token).catch(() => undefined),
          goPlusPromise,
        ]);

      if (!liquidity) {
        sourcesUnavailable.push("Base DEX pool search");
      }

      const rawOwner = owner1 ?? owner2 ?? goplus?.ownerAddress ?? null;
      let ownerAddress: string | null = null;
      let ownerRenounced: boolean | null = null;
      if (rawOwner) {
        try {
          const normalized = getAddress(rawOwner.toLowerCase());
          ownerAddress = normalized;
          ownerRenounced = normalized.toLowerCase() === ZERO_ADDRESS;
        } catch {
          ownerAddress = null;
          ownerRenounced = null;
        }
      }

      const totalLiquidityUsd = liquidity?.totalQuoteSideUsd ?? 0;
      const scored = computeRiskScore({
        bytecode,
        ownerAddress,
        ownerRenounced,
        isPaused: pausedVal ?? null,
        totalLiquidityUsd,
        minLiquidityUsd,
        goplus,
      });

      const pools = (liquidity?.pools ?? []).slice(0, topPools).map((p) => ({
        dex: p.dex,
        pool: p.pool as string,
        quote: p.quote as string,
        tier: p.tier,
        quoteSideUsd: p.quoteSideUsd,
      }));

      const notes: string[] = [
        "Score and grade (A-F) are rule-based summaries of observed onchain contract properties, Base DEX liquidity, and GoPlus security signals as of the queried block.",
      ];
      if (!includeGoPlus) {
        notes.push("GoPlus security API was disabled in settings; honeypot, tax, and holder fields are omitted.");
      }

      return {
        token: {
          address: meta.address as string,
          symbol: meta.symbol,
          name: meta.name ?? null,
          decimals: meta.decimals,
          totalSupply:
            totalSupplyRaw !== undefined
              ? decimalString(totalSupplyRaw, meta.decimals)
              : null,
        },
        chainId: BASE_CHAIN_ID as 8453,
        block: block === undefined ? 0 : Number(block),
        grade: scored.grade,
        score: scored.score,
        flags: scored.flags,
        contract: {
          codeSizeBytes: bytecode.codeSizeBytes,
          isProxy: bytecode.isProxy || goplus?.isProxy === true,
          implementationAddress: bytecode.implementationAddress,
          ownerAddress,
          ownerRenounced,
          isPaused: pausedVal ?? null,
          hasMintSelector: bytecode.hasMintSelector,
          hasPauseSelector: bytecode.hasPauseSelector,
          hasBlacklistSelector: bytecode.hasBlacklistSelector,
          hasFeeControlSelector: bytecode.hasFeeControlSelector,
        },
        security: {
          isOpenSource: goplus?.isOpenSource ?? null,
          isHoneypot: goplus?.isHoneypot ?? null,
          isMintable: goplus?.isMintable ?? null,
          isBlacklisted: goplus?.isBlacklisted ?? null,
          transferPausable: goplus?.transferPausable ?? null,
          hiddenOwner: goplus?.hiddenOwner ?? null,
          canTakeBackOwnership: goplus?.canTakeBackOwnership ?? null,
          entryTaxPercent: goplus?.entryTaxPercent ?? null,
          exitTaxPercent: goplus?.exitTaxPercent ?? null,
          holderCount: goplus?.holderCount ?? null,
          top10HolderPercent: goplus?.top10HolderPercent ?? null,
        },
        liquidity: {
          totalQuoteSideUsd: totalLiquidityUsd,
          poolCount: liquidity?.pools.length ?? 0,
          topPools: pools,
        },
        notes,
        sourcesUnavailable,
      };
    } catch (e) {
      if (e instanceof AgentFailure) throw e;
      throw new AgentFailure(
        e instanceof Error ? e.message : "Base mainnet could not be read",
        "Base mainnet could not be read right now",
      );
    }
  },
});
