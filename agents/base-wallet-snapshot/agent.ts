import { AgentFailure, defineAgent, s, z } from "@ownflow/agent-sdk";
import { decodeAbiParameters, encodeFunctionData, getAddress } from "viem";
import {
  decimalString,
  erc20Abi,
  ethUsdAt,
  quoteToken,
  usdValue,
} from "../_lib/base-chain/pricing.js";
import {
  BASE_CHAIN_ID,
  multicall,
  readerFromClient,
} from "../_lib/base-chain/reader.js";
import { KNOWN_TOKENS } from "../_lib/base-chain/tokens.js";

/**
 * Base Wallet Snapshot: reports native ETH and major ERC-20 token balances
 * with USD valuations for an address on Base mainnet, read directly from the
 * chain via Multicall3, Chainlink feeds, and Base DEX pools. Data only.
 */
const roundPrice = (n: number) => Number(n.toPrecision(8));
const roundCents = (n: number) => Math.round(n * 100) / 100;

const holdingSchema = z.object({
  symbol: z.string(),
  address: z.string().nullable(),
  decimals: z.number(),
  balance: z.string(),
  priceUsd: z.number().nullable(),
  valueUsd: z.number().nullable(),
  sharePercent: z.number().nullable(),
  priceMethod: z.enum(["chainlink", "peg-assumed", "uniswap-v3", "aerodrome", "unpriced"]),
});

type Holding = z.infer<typeof holdingSchema>;

export default defineAgent({
  id: "base-wallet-snapshot",
  name: "Base Wallet Snapshot",
  description:
    "Reports native ETH and major ERC-20 token balances with USD valuations for an address on Base mainnet, read directly from the chain. Data only.",
  category: "onchain",
  version: "0.1.0",
  defaultPrice: "0.005",
  cacheTtl: { default: 30, min: 0, max: 300 },
  timeoutMs: 25_000,
  dataSources: [
    "Base mainnet RPC (native ETH balance, ERC-20 balanceOf via Multicall3, contract code check)",
    "Chainlink ETH/USD and BTC/USD feeds on Base",
    "Uniswap v3 and Aerodrome pools on Base for non-feed tokens",
  ],
  permissions: { rpc: [8453] },
  options: z.object({
    includeZeroBalances: s.boolean({
      label: "Include zero balances",
      help: "List all tracked Base tokens even when the address holds zero.",
      default: false,
    }),
    minUsdValue: s.number({
      label: "Minimum USD value",
      help: "Exclude priced holdings below this USD threshold (0 includes all non-zero holdings).",
      min: 0,
      max: 100_000,
      default: 0,
    }),
    includeContractCheck: s.boolean({
      label: "Check address type",
      help: "Report whether the address is an externally owned account (EOA) or a smart contract.",
      default: true,
    }),
  }),
  input: z.object({
    address: s.address({
      label: "Address",
      help: "A wallet or contract address on Base mainnet, e.g. 0x...",
    }),
  }),
  check: (input) =>
    /^0x0{40}$/i.test(input.address) ? "address must not be the zero address" : null,
  output: z.object({
    address: z.string(),
    chainId: z.literal(8453),
    block: z.number(),
    addressType: z.enum(["eoa", "contract", "unknown"]),
    ethBalance: z.string(),
    ethPriceUsd: z.number().nullable(),
    totalUsd: z.number(),
    nonZeroCount: z.number(),
    pricedCount: z.number(),
    unpricedCount: z.number(),
    tokensChecked: z.number(),
    holdings: z.array(holdingSchema),
    notes: z.array(z.string()),
    sourcesUnavailable: z.array(z.string()),
  }),
  display: [
    {
      type: "keyValue",
      title: "Wallet Summary",
      items: [
        { label: "Address", path: "address", format: "address" },
        { label: "Address Type", path: "addressType" },
        { label: "Total Priced Value (USD)", path: "totalUsd", format: "usd" },
        { label: "ETH Balance", path: "ethBalance" },
        { label: "Non-zero Assets", path: "nonZeroCount", format: "number" },
        { label: "Block", path: "block", format: "number" },
      ],
    },
    {
      type: "table",
      title: "Holdings",
      rows: "holdings",
      columns: [
        { key: "symbol", label: "Asset" },
        { key: "balance", label: "Balance" },
        { key: "priceUsd", label: "Price (USD)", format: "usd" },
        { key: "valueUsd", label: "Value (USD)", format: "usd" },
        { key: "sharePercent", label: "Share (%)", format: "percent" },
        { key: "priceMethod", label: "Pricing" },
      ],
    },
  ],
  async run(ctx, input) {
    const reader = readerFromClient(ctx.rpc(8453));
    const address = getAddress(input.address.toLowerCase());
    const { includeZeroBalances, minUsdValue, includeContractCheck } = ctx.options;

    try {
      const balanceCalls = KNOWN_TOKENS.map((t) => ({
        to: t.address,
        data: encodeFunctionData({
          abi: erc20Abi,
          functionName: "balanceOf",
          args: [address],
        }),
      }));

      const [block, ethWei, code, rawBalances, ethUsd] = await Promise.all([
        reader.blockNumber(),
        reader.getBalance(address),
        includeContractCheck ? reader.getCode(address).catch(() => undefined) : Promise.resolve(undefined),
        multicall(reader, balanceCalls),
        ethUsdAt(reader),
      ]);

      if (block === undefined && ethWei === undefined) {
        throw new AgentFailure(
          "Base RPC could not be read",
          "Base mainnet could not be read right now",
        );
      }

      const sourcesUnavailable: string[] = [];
      const notes: string[] = [];

      if (ethWei === undefined) sourcesUnavailable.push("native ETH balance");
      if (ethUsd === undefined) sourcesUnavailable.push("Chainlink ETH/USD feed");

      let addressType: "eoa" | "contract" | "unknown" = "unknown";
      if (includeContractCheck) {
        if (code === undefined) {
          sourcesUnavailable.push("address bytecode check");
        } else {
          addressType = code !== "0x" && code.length > 2 ? "contract" : "eoa";
        }
      }

      const ethAmount = ethWei ?? 0n;
      const ethBalanceStr = decimalString(ethAmount, 18);
      const rawHoldings: (Holding & { isZero: boolean })[] = [];

      if (ethAmount > 0n || includeZeroBalances) {
        const ethVal = ethUsd !== undefined ? usdValue(ethAmount, 18, ethUsd) : null;
        rawHoldings.push({
          symbol: "ETH",
          address: null,
          decimals: 18,
          balance: ethBalanceStr,
          priceUsd: ethUsd !== undefined ? roundPrice(ethUsd) : null,
          valueUsd: ethVal,
          sharePercent: null,
          priceMethod: ethUsd !== undefined ? "chainlink" : "unpriced",
          isZero: ethAmount === 0n,
        });
      }

      let hasPegAssumed = false;
      const tokenEntries = KNOWN_TOKENS.map((token, i) => {
        const raw = rawBalances[i];
        if (!raw) {
          sourcesUnavailable.push(`${token.symbol} balance`);
          return { token, amount: undefined as bigint | undefined };
        }
        try {
          const [amount] = decodeAbiParameters([{ type: "uint256" }], raw);
          return { token, amount };
        } catch {
          sourcesUnavailable.push(`${token.symbol} balance`);
          return { token, amount: undefined as bigint | undefined };
        }
      });

      const tokensToProcess = tokenEntries.filter(
        (e): e is { token: (typeof KNOWN_TOKENS)[number]; amount: bigint } =>
          e.amount !== undefined && (e.amount > 0n || includeZeroBalances),
      );

      const quoted = await Promise.all(
        tokensToProcess.map(async ({ token, amount }) => {
          if (amount === 0n && token.method === "pool") {
            return { token, amount, quote: null };
          }
          const quote = await quoteToken(reader, {
            address: token.address,
            symbol: token.symbol,
            decimals: token.decimals,
          });
          return { token, amount, quote };
        }),
      );

      for (const { token, amount, quote } of quoted) {
        if (quote?.method === "peg-assumed") hasPegAssumed = true;
        if (amount > 0n && !quote) {
          sourcesUnavailable.push(`${token.symbol} USD price`);
        }
        const valueUsd = quote ? usdValue(amount, token.decimals, quote.usd) : null;
        rawHoldings.push({
          symbol: token.symbol,
          address: token.address,
          decimals: token.decimals,
          balance: decimalString(amount, token.decimals),
          priceUsd: quote ? roundPrice(quote.usd) : null,
          valueUsd,
          sharePercent: null,
          priceMethod: quote ? quote.method : "unpriced",
          isZero: amount === 0n,
        });
      }

      const filtered = rawHoldings.filter((h) => {
        if (minUsdValue <= 0) return true;
        if (h.valueUsd === null) return !h.isZero;
        return h.valueUsd >= minUsdValue;
      });

      filtered.sort((a, b) => {
        const av = a.valueUsd ?? -1;
        const bv = b.valueUsd ?? -1;
        if (bv !== av) return bv - av;
        return a.symbol.localeCompare(b.symbol);
      });

      const totalUsd = roundCents(
        filtered.reduce((sum, h) => sum + (h.valueUsd ?? 0), 0),
      );

      const holdings: Holding[] = filtered.map(({ isZero: _isZero, ...h }) => ({
        ...h,
        sharePercent:
          totalUsd > 0 && h.valueUsd !== null
            ? roundCents((h.valueUsd / totalUsd) * 100)
            : null,
      }));

      const nonZeroCount = rawHoldings.filter((h) => !h.isZero).length;
      const pricedCount = holdings.filter((h) => h.valueUsd !== null).length;
      const unpricedCount = holdings.filter((h) => h.valueUsd === null).length;

      if (hasPegAssumed) {
        notes.push(
          "US dollar stablecoins (USDC, USDbC, DAI, USDT) are valued at an assumed 1 USD peg.",
        );
      }
      notes.push(
        `Checked native ETH and ${KNOWN_TOKENS.length} major Base ERC-20 tokens directly from Base mainnet state.`,
      );

      return {
        address,
        chainId: BASE_CHAIN_ID as 8453,
        block: block === undefined ? 0 : Number(block),
        addressType,
        ethBalance: ethBalanceStr,
        ethPriceUsd: ethUsd !== undefined ? roundPrice(ethUsd) : null,
        totalUsd,
        nonZeroCount,
        pricedCount,
        unpricedCount,
        tokensChecked: KNOWN_TOKENS.length + 1,
        holdings,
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
