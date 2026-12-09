# Base Token Risk Scanner

Scans any ERC-20 token contract on Base mainnet for upgradeable proxy patterns, ownership status, privileged bytecode selectors, Base DEX liquidity depth, and GoPlus security signals (honeypot, transfer tax, source verification, and holder concentration). Produces a deterministic, rule-based grade (`A`–`F`). Data only.

## What it returns

- **Rule-based risk grade**: `grade` (`A`, `B`, `C`, `D`, or `F`), numeric `score` (`0`–`100`), and `flags` listing every triggered rule.
- **Token metadata**: normalized address, `symbol`, `name`, `decimals`, and formatted `totalSupply`.
- **Onchain contract profile**: deployed bytecode size, EIP-1967 / EIP-1167 proxy status and implementation address, `owner()` / `getOwner()` address and whether ownership is renounced (`0x0000...0000`), `paused()` state, and bytecode selector matches for `mint`, `pause`, `blacklist`, and `feeControl`.
- **GoPlus security signals**: open-source verification, honeypot flag, mintable/blacklist/pausable flags, hidden owner and ownership-reclaim flags, reported entry/exit transfer tax percentages, holder count, and top-10 holder concentration percentage.
- **Base DEX liquidity**: total quote-side liquidity in USD across Uniswap v3 and Aerodrome (WETH and USDC pairs), pool count, and the deepest pools table.
- **Transparency fields**: `notes` and `sourcesUnavailable` whenever an upstream source (such as GoPlus or a pool lookup) is unavailable or disabled.

## Settings

| Option | Default | Description |
| --- | --- | --- |
| `minLiquidityUsd` | `10000` | Flags tokens whose total Base DEX quote-side liquidity is below this USD amount (`0`–`10000000`). |
| `includeGoPlus` | `true` | Queries the public GoPlus Base token security API. Turn off for pure Base RPC-only inspection. |
| `topPools` | `5` | Maximum number of Base DEX pools returned in the table (`1`–`10`). |

## Data sources

- **Base mainnet RPC (`8453`, read-only)**: contract bytecode, EIP-1967 storage slots, ERC-20 metadata, `owner()`, `getOwner()`, `paused()`, and Uniswap v3 / Aerodrome pool quote reserves.
- **GoPlus Security API v1 (`api.gopluslabs.io`)**: public Base chain token security endpoint (no API key required).

## Limits

- Read-only inspection of Base mainnet (`8453`) contracts only.
- Bytecode selector detection checks standard Solidity `PUSH4` dispatchers and does not decompile custom assembly or off-chain governance controls.
- Non-contract addresses (EOAs), non-ERC-20 contracts, and the zero address are refused before returning a report.
- All outputs are factual, rule-based snapshots as of the queried block.
