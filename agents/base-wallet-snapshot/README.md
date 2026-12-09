# Base Wallet Snapshot

Reports native ETH and major ERC-20 token balances with USD valuations for any address on Base mainnet, read directly from onchain state. Data only.

## What it returns

- **Wallet summary**: normalized address, chain ID (`8453`), block number, address type (`eoa`, `contract`, or `unknown`), native ETH balance, ETH/USD price, total priced USD value, non-zero asset count, priced count, and unpriced count.
- **Holdings table**: each included asset with its symbol, contract address (`null` for native ETH), decimals, plain decimal balance string, USD price, USD value, percentage share of the priced total, and pricing method (`chainlink`, `peg-assumed`, `uniswap-v3`, `aerodrome`, or `unpriced`).
- **Transparency fields**: `notes` describing pricing assumptions (such as the assumed 1 USD peg for dollar stablecoins) and `sourcesUnavailable` listing any balance, bytecode, or price reads that could not be fetched.

## Tracked assets

Native ETH plus 10 Base mainnet ERC-20 tokens:

- **Chainlink feeds**: ETH, WETH (ETH/USD), cbBTC (BTC/USD)
- **Assumed 1 USD peg**: USDC, USDbC, DAI, USDT
- **Deepest Base DEX pool (Uniswap v3 / Aerodrome, minimum $1,000 quote-side liquidity)**: cbETH, wstETH, AERO, DEGEN

## Settings

| Option | Default | Description |
| --- | --- | --- |
| `includeZeroBalances` | `false` | When enabled, lists all 11 tracked assets even if the balance is zero. |
| `minUsdValue` | `0` | Hides priced holdings below this USD amount (range `0` to `100000`). |
| `includeContractCheck` | `true` | Checks `eth_getCode` to report whether the address is an EOA or a smart contract. |

## Data sources

- Base mainnet RPC (`eth_blockNumber`, `eth_getBalance`, `eth_getCode`, and `balanceOf` batched through Multicall3)
- Chainlink ETH/USD and BTC/USD price feeds on Base mainnet
- Uniswap v3 and Aerodrome pools on Base mainnet

## Limits

- Read-only Base mainnet (`8453`) calls only; no external web APIs or API keys required.
- Only native ETH and the 10 listed Base ERC-20 tokens are checked; other tokens, LP positions, and staking contracts are not included.
- The zero address (`0x0000000000000000000000000000000000000000`) is refused before execution.
- Outputs are factual onchain snapshots as of the queried block.
