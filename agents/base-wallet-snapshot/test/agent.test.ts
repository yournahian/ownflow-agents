import { fileURLToPath } from "node:url";
import type { Address } from "viem";
import { describe, expect, it } from "vitest";
import { executeAgent, scanOutput } from "@ownflow/agent-sdk";
import { runAgent } from "@ownflow/agent-sdk/testing";
import agent from "../agent.js";
import { readerBackend } from "../../_lib/base-chain/testing/backend.js";
import { FakeBase } from "../../_lib/base-chain/testing/fakeBase.js";
import { addr, setBalance, setFeeds, setV3Pool } from "../../_lib/base-chain/testing/world.js";
import { KNOWN_TOKENS } from "../../_lib/base-chain/tokens.js";

const tok = (symbol: string) => KNOWN_TOKENS.find((t) => t.symbol === symbol)!.address;
const WETH = tok("WETH");
const USDC = tok("USDC");
const CBBTC = tok("cbBTC");
const DEGEN = tok("DEGEN");
const WALLET = addr(0xabcd);
const NOW = () => new Date("2026-12-09T12:00:00.000Z");

function setupWorld(wallet: Address = WALLET): FakeBase {
  const f = new FakeBase();
  f.block = 32_000_000n;
  setFeeds(f, { eth: 3_000, btc: 90_000 });
  // Initialize all known token balances to 0 for the wallet
  for (const t of KNOWN_TOKENS) {
    setBalance(f, t.address, wallet, 0n);
  }
  // Native ETH: 1.5 ETH ($4,500)
  f.balances.set(wallet.toLowerCase(), 1_500_000_000_000_000_000n);
  // USDC: 2,000 USDC ($2,000)
  setBalance(f, USDC, wallet, 2_000n * 10n ** 6n);
  // cbBTC: 0.01 cbBTC ($900)
  setBalance(f, CBBTC, wallet, 1_000_000n);
  // DEGEN: 50,000 DEGEN priced via Uniswap v3 WETH pool at $0.002 ($100)
  setBalance(f, DEGEN, wallet, 50_000n * 10n ** 18n);
  setV3Pool(f, {
    token: DEGEN,
    quote: WETH,
    fee: 3_000,
    pool: addr(0xde9),
    token0: WETH,
    ratio: 1.5e6,
    quoteBalance: 500n * 10n ** 18n,
  });
  return f;
}

const run = (f: FakeBase, address: string, options: Record<string, unknown> = {}) =>
  executeAgent(agent, { address }, { settings: { options }, backend: readerBackend(f), now: NOW });

const ok = async (f: FakeBase, address: string, options: Record<string, unknown> = {}) => {
  const r = await run(f, address, options);
  if (!r.ok) throw new Error(`expected ok result, got: ${r.kind} (${r.reason})`);
  return r.output as any;
};

describe("Base Wallet Snapshot", () => {
  it("reports native ETH and ERC-20 holdings with USD valuations sorted by value", async () => {
    const o = await ok(setupWorld(), WALLET);
    expect(o.chainId).toBe(8453);
    expect(o.block).toBe(32_000_000);
    expect(o.addressType).toBe("eoa");
    expect(o.ethBalance).toBe("1.5");
    expect(o.ethPriceUsd).toBe(3_000);
    expect(o.totalUsd).toBe(7_500);
    expect(o.nonZeroCount).toBe(4);
    expect(o.pricedCount).toBe(4);
    expect(o.unpricedCount).toBe(0);
    expect(o.tokensChecked).toBe(KNOWN_TOKENS.length + 1);
    expect(o.holdings.map((h: any) => h.symbol)).toEqual(["ETH", "USDC", "cbBTC", "DEGEN"]);
    expect(o.holdings[0]).toMatchObject({
      symbol: "ETH",
      address: null,
      balance: "1.5",
      priceUsd: 3_000,
      valueUsd: 4_500,
      sharePercent: 60,
      priceMethod: "chainlink",
    });
    expect(o.holdings[1]).toMatchObject({
      symbol: "USDC",
      balance: "2000",
      priceUsd: 1,
      valueUsd: 2_000,
      priceMethod: "peg-assumed",
    });
    expect(o.holdings[2]).toMatchObject({
      symbol: "cbBTC",
      balance: "0.01",
      priceUsd: 90_000,
      valueUsd: 900,
      priceMethod: "chainlink",
    });
    expect(o.holdings[3]).toMatchObject({
      symbol: "DEGEN",
      balance: "50000",
      valueUsd: 100,
      priceMethod: "uniswap-v3",
    });
    expect(o.sourcesUnavailable).toEqual([]);
    expect(o.notes.join(" ")).toContain("assumed 1 USD peg");
  });

  it("produces data-only output with timestamp and sources", async () => {
    const o = await ok(setupWorld(), WALLET);
    expect(o.asOf).toBe("2026-12-09T12:00:00.000Z");
    expect(o.sources.length).toBeGreaterThan(0);
    expect(scanOutput(o, agent.freeTextKeys ?? [])).toEqual([]);
  });

  it("detects smart contract addresses and respects includeContractCheck=false", async () => {
    const f = setupWorld();
    f.getCode = async () => "0x6080604052";
    const contractOut = await ok(f, WALLET, { includeContractCheck: true });
    expect(contractOut.addressType).toBe("contract");

    const skippedOut = await ok(f, WALLET, { includeContractCheck: false });
    expect(skippedOut.addressType).toBe("unknown");
  });

  it("includes zero-balance tokens when includeZeroBalances is enabled", async () => {
    const o = await ok(setupWorld(), WALLET, { includeZeroBalances: true });
    expect(o.holdings).toHaveLength(KNOWN_TOKENS.length + 1);
    expect(o.nonZeroCount).toBe(4);
    expect(o.totalUsd).toBe(7_500);
  });

  it("filters out holdings below minUsdValue", async () => {
    const o = await ok(setupWorld(), WALLET, { minUsdValue: 500 });
    expect(o.holdings.map((h: any) => h.symbol)).toEqual(["ETH", "USDC", "cbBTC"]);
    expect(o.totalUsd).toBe(7_400);
    expect(o.nonZeroCount).toBe(4);
  });

  it("handles an empty wallet cleanly", async () => {
    const f = new FakeBase();
    f.block = 32_000_000n;
    setFeeds(f, { eth: 3_000, btc: 90_000 });
    const emptyWallet = addr(0x9999);
    for (const t of KNOWN_TOKENS) {
      setBalance(f, t.address, emptyWallet, 0n);
    }
    const o = await ok(f, emptyWallet);
    expect(o.totalUsd).toBe(0);
    expect(o.ethBalance).toBe("0");
    expect(o.nonZeroCount).toBe(0);
    expect(o.holdings).toEqual([]);
  });

  it("refuses invalid addresses, the zero address, and invalid option values", async () => {
    const input = agent.commands.default.input;
    for (const bad of [{}, { address: "not-an-address" }, { address: "0x1234" }]) {
      expect(input.safeParse(bad).success).toBe(false);
    }
    const zeroRes = await run(setupWorld(), "0x0000000000000000000000000000000000000000");
    expect(zeroRes).toMatchObject({ ok: false, kind: "refused" });
    expect(agent.options.safeParse({ minUsdValue: -1 }).success).toBe(false);
    expect(agent.options.safeParse({}).success).toBe(true);
  });

  it("fails cleanly without charging when Base RPC is unreachable", async () => {
    const f = setupWorld();
    f.failAll = true;
    const r = await run(f, WALLET);
    expect(r).toMatchObject({ ok: false });
  });

  it("replays the recorded Base mainnet fixture offline via runAgent", async () => {
    const fixtures = fileURLToPath(new URL("./fixtures", import.meta.url));
    const r = await runAgent(
      agent,
      { address: "0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045" },
      { fixtures, now: NOW },
    );
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const out = r.output as any;
    expect(out.address).toBe("0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045");
    expect(out.chainId).toBe(8453);
    expect(out.block).toBeGreaterThan(0);
    expect(out.totalUsd).toBeGreaterThanOrEqual(0);
    expect(scanOutput(out, agent.freeTextKeys ?? [])).toEqual([]);
  });
});
