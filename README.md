# HSK Trading Desk

A trading agent for HSKSwap on HSK Chain, built as a desk of three seats instead of one AI trader:

| Seat | What it does | Can it trade? |
|---|---|---|
| Analyst (free models on OpenRouter or Tenzro, or rules) | Reads pool prices, the Gate.io reference price, EMA, RSI and volatility, then proposes one trade or "hold" with its reasoning | No |
| Risk officer (free models on OpenRouter or Tenzro, or rules) | Challenges the proposal and approves, shrinks or vetoes it. It can never make a trade bigger | No |
| Executor (code, no model) | Gets a fresh quote, runs the risk engine, sets `amountOutMinimum`, sends the swap, reports the fill | Only approved orders |

Under all three sits a deterministic risk engine. It checks every order right before signing, including orders typed in chat and stop-loss exits. No model output can raise a limit or skip a check.

The whole debate (proposal, challenge, engine verdict, fill) streams live to the dashboard and to Telegram, so you watch each decision happen.

Built for the HSK Chain Horizon Hackathon Seoul, track "AI Agent Trading".

First real swap by the desk on HSK testnet, sent through HSKSwap's SwapRouter02 after the risk officer and the risk engine approved it: [0x9d43…d170](https://testnet-explorer.hsk.xyz/tx/0x9d434907262c5c4f3e43f5e34fad52106a609971f28cf2fbaee72a90d814d170) (0.015 WHSK for 2.4958 SWA).

## What it does

- Watches the HSKSwap mainnet pools for HSK/USDT, ETH/USDT and BTC/USDT every 15 seconds, plus Gate.io's public ticker for each pair.
- Finds spread opportunities: when the pool is cheaper than the reference exchange by more than the pool fee, the analyst proposes a buy. When it is richer and we hold the asset, a sell.
- Follows trend (EMA 8 vs EMA 21) and RSI extremes.
- Trades on HSKSwap's SwapRouter02 with a quote from QuoterV2 (or pool math on testnet) and a slippage floor on every swap.
- Shows positions, realized and unrealized P&L, an equity curve, the trade log with reasons and transaction links, and the desk debate.
- Chat in English or Korean changes position size, trade frequency, risk level and target assets. Chat can lower any limit; it cannot raise one past the ceiling in `.env`.

## Modes

| Mode | Prices from | Fills | Funds at risk |
|---|---|---|---|
| `paper` (default) | HSKSwap mainnet pools and QuoterV2, read-only | Simulated from the real quote (fee and price impact included) | None |
| `testnet` | The configured testnet pool | Real swaps on HSK testnet (chain 133) | Test tokens |
| `mainnet` | HSKSwap mainnet | Real swaps on HSK Chain (chain 177) | Real funds. Refuses to start unless `MAINNET_TRADING_ENABLED=true` and the trade, position and daily-loss ceilings are set explicitly. Per-trade ceiling can't exceed 100 USDT |

## Setup

Needs Node.js 20 or newer.

```bash
npm install --ignore-scripts
cp .env.example .env      # then edit
npm run typecheck
npm test
npm start                 # dashboard on http://127.0.0.1:8787
```

Paper mode needs nothing in `.env`. Add `OPENROUTER_API_KEY` and/or `TENZRO_API_KEY` to switch the analyst and risk officer from rules to models. The default chain is OpenRouter free models (`baidu/ernie-5.5-flash-preview:free`, `openrouter/free`, `google/gemma-4-31b-it:free`, all $0), then Tenzro Qwen (`qwen3.8-27b`, `qwen3.5-4b`). Change it with `LLM_ORDER`, `OPENROUTER_MODELS` and `TENZRO_MODELS`. OpenRouter is limited to free models: the app refuses to start if `OPENROUTER_MODELS` lists a paid one.

Model fallback: when a model has no capacity, runs out of credits or is rate limited, the next model in the list answers and the busy one is skipped for 5 minutes. If every model fails, the rule-based analyst and risk officer take that round, so the desk never stops for lack of a model. The dashboard shows which model made each call.

On a server, keep `HOST=127.0.0.1` and open the dashboard through an SSH tunnel (`ssh -L 8787:127.0.0.1:8787 you@server`), or set `DASHBOARD_TOKEN` and open `http://host:8787/?token=...`.

Testnet: create a throwaway wallet, fund it with testnet HSK, set `MODE=testnet`, `PRIVATE_KEY`, and the smaller testnet limits suggested in `.env.example`. The executor wraps HSK to WHSK when it needs to and approves only the amount of each trade.

Telegram: create a bot with BotFather, set `TELEGRAM_BOT_TOKEN`, message the bot once to get your chat id, add it to `TELEGRAM_ALLOWED_CHAT_IDS`, restart. Any other chat is refused.

## Public page: anyone can use it, nobody can stop it

The dashboard is open to everyone. Visitors (no token) can:

- watch prices, the live desk debate, positions, P&L and every trade with its explorer link
- ask the desk anything in English or Korean ("why did you buy?", "지금 포지션 알려줘")
- suggest a trade (`buy tWETH 5`). A suggestion is capped at half the per-trade limit, the desk takes one every 30 seconds from all visitors together, and it trades only if the risk officer and every risk rule approve it

Only the owner (`?token=` with `DASHBOARD_TOKEN`) can change limits, risk level or targets, pause, resume, or use the kill switch. The owner can also place an order in chat (`buy tWETH 20`): the risk officer gives its view but cannot block it, and the risk engine's hard limits still apply.

What keeps it running:

- per-visitor rate limits on chat (8 a minute) and reads, a cap on live connections, a shared budget for visitors' model calls
- the daily-loss pause lifts by itself at the next UTC day (owner pauses and the kill switch don't)
- a watchdog exits the process if prices stop for 5 minutes, so Docker restarts it; stray errors are logged instead of crashing it
- models fall back from OpenRouter free models to Tenzro to rules
- on testnet, a damaged journal or settings file is moved aside instead of blocking the start (on mainnet it still stops for a human)
- when the wallet is low on gas the page shows its address and the faucet link, so anyone can top it up

## Deploy on a VPS with Dokploy

The repo includes a `Dockerfile` (Bun 1.4.4, runs as a non-root user, health check on `/healthz`) and a `docker-compose.yml`.

1. In Dokploy, create a project, then an **Application**. Source: this GitHub repo, branch `main`.
2. Build type: **Dockerfile** (path `./Dockerfile`).
3. **Environment**: paste the variables from your `.env` (mode, wallet key, model keys, limits). Add `DASHBOARD_TOKEN` with a random value of 24+ characters (`openssl rand -hex 24`): it is your owner key. `HOST`, `PORT`, `DATA_DIR` and `TRUST_PROXY` are already set in the image.
4. **Mounts**: add a **Volume** mount (not a bind mount) at `/app/data`. The journal, settings and kill switch live there and must survive redeploys.
5. **Domains**: add a domain with container port `8787` and HTTPS on.
6. Deploy. Share `https://your-domain/` with anyone. Open `https://your-domain/?token=YOUR_TOKEN` yourself for owner controls.

Run exactly one instance. Two copies would trade twice and write two journals.

Without Dokploy: `cp .env.example .env`, edit it, then `docker compose up -d`. The compose file publishes the dashboard on `127.0.0.1:8787` only; reach it with an SSH tunnel.

## Risk model

Hard ceilings come from `.env`. Runtime settings (changed by chat or by the low / medium / high presets) are always clamped inside them. The engine checks, in order:

| Rule | Blocks when |
|---|---|
| `kill_switch` | The kill switch is on. Blocks everything, exits included. Saved to disk, so it stays on after a restart |
| `size` | The order size is zero or negative |
| `stale_price` | The latest price is older than 3 poll intervals plus 15 s |
| `daily_loss` | Today's P&L is at or below the daily loss limit. Also pauses the desk. Exits still allowed |
| `paused` | The desk is paused. Exits still allowed |
| `target` | The asset is not in the target list |
| `balance` | Not enough cash for a buy, or selling more than is held |
| `max_trade` | The order is bigger than the per-trade limit |
| `max_position` | The buy would take the position past the per-asset limit |
| `trades_per_hour` | Too many trades in the last hour |
| `cooldown` | The last trade was too recent |
| `min_liquidity` | The pool's depth near the current price is below the floor |
| `price_sanity` | A buy when the pool is more than 10% away from the reference price (thin or manipulated pool) |
| `slippage` | Expected price impact (on top of the pool fee) is above the limit |

Stop-loss and take-profit are checked on every price update. They create sell orders that skip the analyst but still pass the engine.

On top of the engine: every swap sets `amountOutMinimum` from a fresh quote (never zero), approvals are for the exact amount, transactions are simulated before sending, failed swaps are logged and not retried, and invalid model output counts as "hold" (analyst) or "veto" (risk officer).

## The journal

Every proposal, review, block, order, fill and settings change is appended to `data/<mode>/journal.jsonl`. Each line includes the SHA-256 hash of the line before it, so editing or deleting any past line breaks the chain. `npm run verify-journal` checks it. On restart, positions and P&L are rebuilt from this file. Numbers on the dashboard come only from it.

## Chat commands

Plain language works when a model key (Tenzro or OpenRouter) is set. The fixed commands work without one.

| English | 한국어 | Does |
|---|---|---|
| `status`, `pnl`, `positions`, `trades`, `why` | `상태`, `손익`, `포지션`, `거래`, `이유` | Show state, P&L, positions, last 5 trades, reasoning behind the last decision |
| `size 40`, `position 150` | `크기 40` | Per-trade and per-asset limits |
| `freq 120`, `cooldown 300`, `trades 3` | `빈도 120` | Seconds between desk rounds, cooldown, trades per hour |
| `stop 4`, `tp 6`, `slippage 40`, `loss 25` | `손절 4`, `익절 6` | Stop-loss %, take-profit %, max price impact in bps, daily loss limit |
| `risk low` / `medium` / `high` | `리스크 낮음` / `보통` / `높음` | Apply a preset |
| `assets HSK,ETH` | `자산 HSK,ETH` | Target assets |
| `buy HSK 20`, `sell HSK 20` | `매수 HSK 20`, `매도 HSK 20` | Manual order. Still goes through the risk officer and the engine |
| `pause`, `resume`, `kill`, `unkill`, `run` | `정지`, `재개`, `긴급정지`, `긴급해제`, `실행` | Desk control |

## Verified addresses

Each address was checked on-chain on 2026-11-30 (code present, `router.factory()` and `router.WETH9()` match, pool balances read).

HSK Chain mainnet (177), RPC `https://mainnet.hsk.xyz`:

| Contract | Address |
|---|---|
| SwapRouter02 | `0x2c16f75b95Cf1390c328aB70e2CEE7f4b80bD8F3` |
| UniswapV3Factory | `0x972cA9D1662F5e029cD18327D29026532E84c742` |
| QuoterV2 | `0x603f70466fDdbE3F238220B9a74FFF419a2BbFDD` |
| WHSK | `0xB210D2120d57b758EE163cFfb43e73728c471Cf1` |
| USDT (6 decimals) | `0xF1B50eD67A9e2CC94Ad3c477779E2d4cBfFf9029` |
| WHSK/USDT 0.3% pool | `0x4ff515761864e7838b0adb8b5b2b8b7a068905dc` (about 5.2M WHSK / 417k USDT) |
| WETH/USDT 0.3% pool | `0xb92b79ed6b370d5cfee2e14b1d0983c258304c16` |
| WBTC/USDT 0.3% pool | `0xd9ea2ce468957ba49ccc38c4758ed6ecd561449a` |

A second V3 deployment (factory `0xD136…65D4`, router `0x1f38…dc64`) shares the same WHSK, but its WHSK/USDT pools hold under 6 WHSK. It is not used.

HSK testnet (133), RPC `https://testnet.hsk.xyz`: SwapRouter02 `0xa6914E66690c6794244B5f66a09eAEbf66254237`, factory `0x2dC2c21D1049F786C535bF9d45F999dB5474f3A0`, WHSK `0xca8aaceec5db1e91b9ed3a344ba026c4a2b3ebf6`, tUSDT `0x5a59130edc19ee24151d2e87464e053eea5cc1cd` (6 decimals). The desk trades the deep testnet set, about 50M tUSDT per pool: tHSK/tUSDT `0x435cb3e69b3c079efffdb94b0ab97d12a3d39dfa`, tUSDT/tWETH `0xb0875232303b21b1f5f3e6d4958cba3c3d595107`, tUSDT/tWBTC `0xa6c3aaf23053b788cb9e8c4e29b8de1bbe27c93f`. An operator contract rebalances them toward real prices, so they move and the desk compares them with Gate.io (HSK_USDT, ETH_USDT, BTC_USDT). The wallet gets tUSDT from the faucet contract `0x4e60901ec6ac8dd9f6b8e6ff152d66966da44240` (`claim()` mints 10,000 tUSDT). The first testnet market, SWA/WHSK `0x229e13454e67c76c7770388a95b0b9a31096b2e5`, was thin and never moved; it can be put back with `MARKETS_JSON`.

## Project layout

```
src/
  config.ts        env parsing, networks, markets, presets, clamping
  types.ts         shared interfaces
  chain/           viem clients, ABIs, price math, quotes, swaps
  market/          polling feed, reference price, indicators
  desk/            analyst and risk officer (model and rules), executor and desk loop
  risk/engine.ts   the hard limits
  state/           hash-chained journal, portfolio, settings with the kill switch
  server/          HTTP API, server-sent events, chat commands
  telegram/        bot
public/index.html  dashboard
test/              risk rules, price math, indicators, P&L, journal, chat, full desk rounds
```

## 3-minute demo script

1. **(0:00) The problem.** "Most agents in this track are one model with a vault. One model deciding and executing is one point of failure. We built a desk."
2. **(0:20) The dashboard.** Point at the three markets: live HSKSwap prices next to Gate.io, the spread in basis points, pool depth. Mode tag says paper, prices are mainnet.
3. **(0:45) A round.** Type `run`. The feed shows the analyst's proposal with numbers, the risk officer's challenge, the engine's verdict and the fill with its quote cost. Type `why` to get the same reasoning back in chat.
4. **(1:20) The engine says no.** Type `buy HSK 20` twice. The second one is blocked by `cooldown`. Then `size 5000`: capped at the ceiling. "No model and no chat message can go past `.env`."
5. **(1:50) Korean.** Type `리스크 낮음`, then `손익`. Limits drop, P&L comes back in Korean. Same on Telegram.
6. **(2:15) Kill switch.** Press it. Everything stops, exits included, and it survives a restart.
7. **(2:35) Proof.** Show a testnet swap's transaction link in the trade log, then run `npm run verify-journal`: every decision is in a hash-chained log. Close: "Three seats, one set of hard limits, every decision on the record."
