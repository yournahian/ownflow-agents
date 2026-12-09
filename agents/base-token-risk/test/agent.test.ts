import { fileURLToPath } from "node:url";
import { toFunctionSelector, type Address, type Hex } from "viem";
import { describe, expect, it } from "vitest";
import { executeAgent, scanOutput } from "@ownflow/agent-sdk";
import { runAgent } from "@ownflow/agent-sdk/testing";
import agent from "../agent.js";
import { readerBackend } from "../../_lib/base-chain/testing/backend.js";
import { FakeBase } from "../../_lib/base-chain/testing/fakeBase.js";
import { addr, setFeeds, setToken, setV3Pool } from "../../_lib/base-chain/testing/world.js";
import { KNOWN_TOKENS } from "../../_lib/base-chain/tokens.js";

const WETH = KNOWN_TOKENS.find((t) => t.symbol === "WETH")!.address;
const USDC = KNOWN_TOKENS.find((t) => t.symbol === "USDC")!.address;
const AERO = KNOWN_TOKENS.find((t) => t.symbol === "AERO")!.address;
const ZERO = "0x0000000000000000000000000000000000000000" as Address;
const NOW = () => new Date("2026-12-09T12:00:00.000Z");

function makeBackend(
  f: FakeBase,
  goPlusHandler?: (url: string) => { status: number; text: string },
) {
  return readerBackend(f, goPlusHandler ? { fetch: goPlusHandler } : {});
}

function goPlusOk(token: Address, fields: Record<string, unknown>) {
  return () => ({
    status: 200,
    text: JSON.stringify({
      code: 1,
      result: { [token.toLowerCase()]: fields },
    }),
  });
}

function cleanTokenWorld(token: Address): FakeBase {
  const f = new FakeBase();
  f.block = 32_000_000n;
  f.getCode = async () => "0x608060405260043610" as Hex;
  setFeeds(f, { eth: 3_000 });
  setToken(f, token, "CLEAN", 18, "Clean Token");
  f.on(token, "totalSupply()", [], ["uint256"], [1_000_000n * 10n ** 18n]);
  f.on(token, "owner()", [], ["address"], [ZERO]);
  f.on(token, "paused()", [], ["bool"], [false]);
  setV3Pool(f, {
    token,
    quote: USDC,
    fee: 3_000,
    pool: addr(0x5555),
    token0: token,
    ratio: 1e-12,
    quoteBalance: 250_000n * 10n ** 6n,
  });
  return f;
}

describe("Base Token Risk Scanner", () => {
  it("grades a clean, renounced, liquid ERC-20 token as A with data-only output", async () => {
    const token = addr(0x1111);
    const f = cleanTokenWorld(token);
    const backend = makeBackend(
      f,
      goPlusOk(token, {
        is_open_source: "1",
        is_proxy: "0",
        is_mintable: "0",
        is_honeypot: "0",
        transfer_pausable: "0",
        is_blacklisted: "0",
        can_take_back_ownership: "0",
        hidden_owner: "0",
        buy_tax: "0",
        sell_tax: "0",
        holder_count: "4500",
        holders: [{ percent: "0.08" }, { percent: "0.05" }],
      }),
    );

    const r = await executeAgent(agent, { token }, { settings: {}, backend, now: NOW });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const o = r.output as any;
    expect(o.grade).toBe("A");
    expect(o.score).toBe(100);
    expect(o.token).toMatchObject({ symbol: "CLEAN", decimals: 18, totalSupply: "1000000" });
    expect(o.contract).toMatchObject({
      isProxy: false,
      ownerRenounced: true,
      isPaused: false,
      hasMintSelector: false,
      hasBlacklistSelector: false,
    });
    expect(o.security).toMatchObject({
      isOpenSource: true,
      isHoneypot: false,
      entryTaxPercent: 0,
      exitTaxPercent: 0,
      holderCount: 4500,
      top10HolderPercent: 13,
    });
    expect(o.liquidity.totalQuoteSideUsd).toBe(250_000);
    expect(o.sourcesUnavailable).toEqual([]);
    expect(o.asOf).toBe("2026-12-09T12:00:00.000Z");
    expect(scanOutput(o, agent.freeTextKeys ?? [])).toEqual([]);
  });

  it("grades a honeypot contract with proxy, mint, blacklist, high tax, and active owner as F", async () => {
    const token = addr(0x2222);
    const owner = addr(0x9999);
    const impl = addr(0x8888);
    const f = new FakeBase();
    f.block = 32_000_000n;
    const mintSel = toFunctionSelector("mint(address,uint256)").slice(2);
    const blSel = toFunctionSelector("blacklist(address)").slice(2);
    const pauseSel = toFunctionSelector("pause()").slice(2);
    f.getCode = async () => `0x608063${mintSel}63${blSel}63${pauseSel}` as Hex;
    f.getStorageAt = async () => `0x000000000000000000000000${impl.slice(2)}` as Hex;
    setToken(f, token, "RISKY", 18, "Risky Token");
    f.on(token, "totalSupply()", [], ["uint256"], [100_000n * 10n ** 18n]);
    f.on(token, "owner()", [], ["address"], [owner]);
    f.on(token, "paused()", [], ["bool"], [true]);

    const backend = makeBackend(
      f,
      goPlusOk(token, {
        is_open_source: "0",
        is_proxy: "1",
        is_mintable: "1",
        is_honeypot: "1",
        transfer_pausable: "1",
        is_blacklisted: "1",
        hidden_owner: "1",
        buy_tax: "0.05",
        sell_tax: "0.25",
        holder_count: "12",
        holders: [{ percent: "0.75" }],
      }),
    );

    const r = await executeAgent(agent, { token }, { settings: {}, backend, now: NOW });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const o = r.output as any;
    expect(o.grade).toBe("F");
    expect(o.score).toBeLessThanOrEqual(20);
    expect(o.contract).toMatchObject({
      isProxy: true,
      ownerRenounced: false,
      isPaused: true,
      hasMintSelector: true,
      hasBlacklistSelector: true,
      hasPauseSelector: true,
    });
    expect(o.security).toMatchObject({
      isHoneypot: true,
      isOpenSource: false,
      exitTaxPercent: 25,
      top10HolderPercent: 75,
    });
    expect(o.flags.join(" ")).toContain("honeypot");
    expect(scanOutput(o, agent.freeTextKeys ?? [])).toEqual([]);
  });

  it("supports includeGoPlus=false for pure Base RPC inspection", async () => {
    const token = addr(0x3333);
    const f = cleanTokenWorld(token);
    let fetchCalled = false;
    const backend = makeBackend(f, () => {
      fetchCalled = true;
      return { status: 200, text: "{}" };
    });

    const r = await executeAgent(
      agent,
      { token },
      { settings: { options: { includeGoPlus: false } }, backend, now: NOW },
    );
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const o = r.output as any;
    expect(fetchCalled).toBe(false);
    expect(o.security.isHoneypot).toBeNull();
    expect(o.notes.join(" ")).toContain("disabled");
  });

  it("respects minLiquidityUsd and topPools options", async () => {
    const token = addr(0x4444);
    const f = cleanTokenWorld(token);
    setV3Pool(f, {
      token,
      quote: WETH,
      fee: 10_000,
      pool: addr(0x5556),
      token0: token,
      ratio: 1e-6,
      quoteBalance: 10n * 10n ** 18n,
    });

    const backend = makeBackend(
      f,
      goPlusOk(token, {
        is_open_source: "1",
        is_honeypot: "0",
        buy_tax: "0",
        sell_tax: "0",
      }),
    );

    const r = await executeAgent(
      agent,
      { token },
      { settings: { options: { minLiquidityUsd: 1_000_000, topPools: 1 } }, backend, now: NOW },
    );
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const o = r.output as any;
    expect(o.liquidity.poolCount).toBe(2);
    expect(o.liquidity.topPools).toHaveLength(1);
    expect(o.flags.join(" ")).toContain("below the $1,000,000 threshold");
  });

  it("degrades gracefully when GoPlus returns an HTTP error", async () => {
    const token = addr(0x5551);
    const f = cleanTokenWorld(token);
    const backend = makeBackend(f, () => ({ status: 503, text: "service unavailable" }));

    const r = await executeAgent(agent, { token }, { settings: {}, backend, now: NOW });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const o = r.output as any;
    expect(o.sourcesUnavailable).toContain("GoPlus API (HTTP 503)");
    expect(o.security.isHoneypot).toBeNull();
  });

  it("refuses invalid input, zero address, EOAs, non-ERC-20 contracts, and RPC outages", async () => {
    const input = agent.commands.default.input;
    for (const bad of [{}, { token: "nope" }, { token: "0x123" }]) {
      expect(input.safeParse(bad).success).toBe(false);
    }

    const f = new FakeBase();
    expect(
      await executeAgent(agent, { token: ZERO }, { settings: {}, backend: makeBackend(f) }),
    ).toMatchObject({ ok: false, kind: "refused" });

    // EOA (code === "0x")
    expect(
      await executeAgent(agent, { token: addr(0x7001) }, { settings: {}, backend: makeBackend(f) }),
    ).toMatchObject({ ok: false, publicReason: expect.stringContaining("not a smart contract") });

    // Contract that is not ERC-20
    const nonErc20 = new FakeBase();
    nonErc20.getCode = async () => "0x60806040" as Hex;
    expect(
      await executeAgent(
        agent,
        { token: addr(0x7002) },
        { settings: {}, backend: makeBackend(nonErc20) },
      ),
    ).toMatchObject({ ok: false, publicReason: expect.stringContaining("ERC-20") });

    // Total RPC outage
    const down = new FakeBase();
    down.failAll = true;
    down.getCode = async () => {
      throw new Error("rpc down");
    };
    expect(
      await executeAgent(
        agent,
        { token: addr(0x7003) },
        { settings: {}, backend: makeBackend(down) },
      ),
    ).toMatchObject({ ok: false });

    expect(agent.options.safeParse({ topPools: 0 }).success).toBe(false);
    expect(agent.options.safeParse({ minLiquidityUsd: -1 }).success).toBe(false);
    expect(agent.options.safeParse({}).success).toBe(true);
  });

  it("replays the recorded Base mainnet + GoPlus fixture for AERO offline", async () => {
    const fixtures = fileURLToPath(new URL("./fixtures", import.meta.url));
    const r = await runAgent(agent, { token: AERO }, { fixtures, now: NOW });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const o = r.output as any;
    expect(o.token.symbol).toBe("AERO");
    expect(o.chainId).toBe(8453);
    expect(o.block).toBeGreaterThan(0);
    expect(["A", "B", "C", "D", "F"]).toContain(o.grade);
    expect(o.liquidity.totalQuoteSideUsd).toBeGreaterThan(0);
    expect(scanOutput(o, agent.freeTextKeys ?? [])).toEqual([]);
  });
});
