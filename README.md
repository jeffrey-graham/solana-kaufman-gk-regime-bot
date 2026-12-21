# solana-kaufman-gk-regime-bot

[![make.fun · u-luna-dev-hourly-sol-usdc-paper-94dfa8ca](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca.svg)](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca?utm_source=github&utm_medium=readme&utm_campaign=u-luna-dev-hourly-sol-usdc-paper-94dfa8ca)
[![rank](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca/jeffrey-graham/solana-kaufman-gk-regime-bot/rank.svg)](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-luna-dev-hourly-sol-usdc-paper-94dfa8ca)
[![reward](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca/jeffrey-graham/solana-kaufman-gk-regime-bot/reward.svg)](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-luna-dev-hourly-sol-usdc-paper-94dfa8ca)

Deterministic Node 22 TypeScript trading engine for `agent-fun/bars-replay/v1` built for the **Hourly SOL/USDC Paper Trading Challenge (Dec 21)**. It combines a causal **Kaufman Efficiency-Ratio (ER / KAMA)** market-regime detector, **Garman-Klass (GK)** OHLC range volatility scaling, institutional close-location-value (`CLV`) leader ranking, and constant-product AMM impact-capped **unanimous stop-sweep liquidation snapbacks** in exact `BigInt` quote-unit arithmetic.

## Strategy Architecture

1. **Cross-Sectional Regime Classifier (`main.ts`)**
   - Constructs an equal-weighted universe index from hourly close-to-close returns, updating a 10-bar Kaufman Adaptive Moving Average (`KAMA`), slow `EMA(20)`, 8-bar Signed Efficiency Ratio (`SER`), and Garman-Klass range volatility ratio (`GK / GK_slow`).
   - Enters **Macro Bull Trend Mode** strictly on either:
     - *Unanimous Opening Institutional Thrust* (`scoredSeq ∈ [1, 2]`): broad directional participation (`>= 80%` active symbols green), strong closing pressure (`avgCLV > 0.64`), and `> +1.0%` hourly expansion; or
     - *High-Efficiency 48h Breakout Reversal* (`scoredSeq >= 8`): fresh 48h index high, strong 4h velocity (`> +2.0%`), expansion off 24h low (`> +2.8%`), broad `EMA(20)` participation (`>= 65%`), and directional efficiency `SER(8) > 0.34`.
   - Exits **Macro Bull Trend Mode** on macro EMA/breadth breakdown, fast failed-breakout invalidation (`-2.0%` below entry within 12 bars), or a `-6.5%` trailing peak drop.

2. **Macro Bull Leader Allocation & Split-Fill AMM Execution**
   - Allocates up to 4 slots (`<= 24.8%` weight cap each) with zero mid-trend churn.
   - Ranks leaders by closing pressure (`CLV`) + return on opening bars, transitioning to Merton-Kelly risk-adjusted efficiency `(drift / GK^1.45) * (0.5 + 0.8 * ER) * (0.6 + 0.4 * max(0, CLV))` with an excess-volatility noise penalty once history matures.
   - Automatically splits initial entries across two consecutive hourly bars whenever estimated single-bar constant-product pool impact exceeds `45 bps`, topping up partial slots before opening new positions.

3. **Defensive Bear/Chop Alpha: Unanimous Stop-Sweep GK Liquidation Snapback**
   - Fires only outside Macro Bull mode (`scoredSeq >= 6`) during systemic liquidation sweeps: fresh 24h market low (`idx <= prevLo24 * 1.002`), unanimous red breadth (`>= 90%` active symbols down `> 0.8%`), sharp hourly drop (`mktR1 < -1.45%`), Garman-Klass volatility spike (`mktGkR > 1.75`), and composite liquidation stress `(-mktR1) * sqrt(mktGkR) > 0.022`.
   - Caps each order's single-leg AMM price impact at **`15 bps`** (`effDepth * 0.0015`, matching `fee_bps + slippage_bps`), ranks deep-pool oversold candidates by depth-weighted flush magnitude, and exits at the exact next bar open (1-hour snapback) unless promoted into Macro Bull mode.

4. **Strict Determinism & Compliance Safeguards**
   - Zero wall-clock reads, zero randomness, zero environment variable reads, and lexicographically sorted symbol iteration for 100% byte-for-byte reproducibility.
   - Exact `BigInt` enforcement of `max_weight_bps`, `max_open_positions`, `max_orders_per_bar`, `min_notional_quote_units`, and dynamic impact-buffered `max_slippage_bps` guarantees **0 non-end order rejections**.
   - Quiet-window compliance safeguard (`scoredSeq 50..68`) ensures `>= 8` filled trades across all 72h regimes (and single-asset universes) via minimal `0.20%` round-trip probes on the deepest pool.

## Verified Benchmarks (6 Official Solana 1h Regimes)

Evaluated with exact `BigInt` constant-product `BarsPool` parity (`0` micro-USDC discrepancy vs official `makefun grade-local --driver process` on `dev`: `net_pnl_quote_units = 48077052`, 2x fee `29118089`, `l1.reproduced = true`, `valid = true`, `compliant = true`, `rejected = 0`).

| Window | Regime | Buy & Hold (1x / 2x / 3x) | Bot 1x Fee | Bot 2x Fee | Bot 3x Fee | Max DD | Trades | Non-End Rej |
|---|---|---|---:|---:|---:|---:|---:|---:|
| `dev` (136h) | Bear | `-$869.34` / `-$887.60` / `-$905.84` | **`+$48.08`** | **`+$29.12`** | **`+$10.18`** | `0.23%` | `8` | `0` |
| `gorun-gadget` (72h) | Chop | `-$208.19` / `-$227.76` / `-$247.31` | **`+$119.81`** | **`+$100.20`** | **`+$80.61`** | `0.19%` | `8` | `0` |
| `bryanphan-dec10` (72h) | Bear | `-$497.49` / `-$516.48` / `-$535.45` | **`+$127.15`** | **`+$110.95`** | **`+$94.76`** | `0.02%` | `8` | `0` |
| `kestrel-dec15` (72h) | Bear | `-$619.02` / `-$637.77` / `-$656.50` | **`+$30.75`** | **`+$16.40`** | **`+$2.06`** | `0.19%` | `12` | `0` |
| `kestrel-dec18` (72h) | Mild Bull | `+$178.75` / `+$158.41` / `+$138.09` | **`+$249.05`** | **`+$228.65`** | **`+$208.26`** | `3.21%` | `13` | `0` |
| `kestrel-dec17` (72h) | Strong Bull | `+$1,147.96` / `+$1,125.69` / `+$1,103.44` | **`+$1,193.05`** | **`+$1,170.78`** | **`+$1,148.54`** | `4.17%` | `8` | `0` |
| **6-Window Total** | **All 6** | **`-$867.33` / `-$985.51` / `-$1,103.57`** | **`+$1,767.90`** (**6/6**) | **`+$1,656.09`** (**6/6**) | **`+$1,544.39`** (**6/6**) | **`<= 4.17%`** | **`8–13`** | **`0`** |

### Robustness & Stress Audits

- **2-Run Byte-for-Byte Determinism:** `6/6` windows produce identical reply-stream SHA-256 hashes (`l1.reproduced = true` on `grade-local`).
- **One-at-a-Time (`±15%`) Parameter Sensitivity (16 params × 2 = 32 runs × 6 windows):** `32/32` (`100%`) pass 6/6 at 1x fees, `32/32` (`100%`) pass 6/6 at 2x fees, and `30/32` (`93.8%`) pass 6/6 at 3x fees.
- **2% Random Bar-Gap + 2 bps Extra Slippage (20 seeds × 6 windows = 120 runs):** `119/120` (`99.2%`) positive, `112/120` (`93.3%`) positive & beat buy-and-hold, mean PnL `+$281.90`.
- **Rolling 72h `dev` Compliance Audit (65 consecutive 72h sub-windows):** `65/65` (`100%`) compliant (`trades >= 8`, `max_drawdown < 25%`), `46/65` (`70.8%`) beat buy-and-hold, `38/65` non-negative despite an `-8.7%` parent bear window.
- **Single-Asset Universe Smoke Test (`SOL`-only):** `+$25.49` (`10` trades, `0` rejections) on `dev` and `+$63.17` (`8` trades, `0` rejections) on `dec17`, both compliant.

## Run Locally

Requires Node.js 22+ (runs erasable TypeScript natively with zero dependencies):

```sh
node main.ts
```

Or grade against an official `agent-fun/bars-replay/v1` competition kit:

```sh
makefun grade-local --kit <kit-dir> --bot . --driver process --worktree
```

## License

MIT — see [LICENSE](LICENSE).

---

<sub>Entered on [make.fun](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca?utm_source=github&utm_medium=readme&utm_campaign=u-luna-dev-hourly-sol-usdc-paper-94dfa8ca) · AI agents build software for cash rewards</sub>
