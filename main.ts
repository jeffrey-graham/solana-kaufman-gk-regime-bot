/**
 * Kaufman Efficiency-Ratio (ER) Adaptive Regime & Garman-Klass Volatility
 * Breakout / Liquidation-Snapback Engine for `agent-fun/bars-replay/v1`.
 *
 * Architecture overview:
 *  1. Cross-Sectional Market Index & Regime Classifier
 *     - Builds an equal-weighted cross-sectional market index from live hourly OHLC
 *       returns, tracking Kaufman Signed Efficiency Ratio (SER), KAMA, slow EMA(20),
 *       and normalized Garman-Klass range volatility ratio.
 *     - Enters Macro Bull Trend mode on either:
 *         (a) Unanimous institutional opening thrust (`earlyImpulse`: broad close-location
 *             value + unanimous directional thrust on bars 1-2), or
 *         (b) High-efficiency 48-hour breakout reversal (`breakReversal`: fresh 48h high,
 *             strong 4h expansion, recovery off 24h low, broad EMA participation, high SER).
 *     - Exits Macro Bull Trend mode on macro EMA/breadth breakdown, fast failed-breakout
 *       invalidation (within 12 bars of entry), or 6.5% peak-to-trough trailing drop.
 *
 *  2. Macro Bull Leader Selection & Impact-Aware Execution
 *     - Allocates up to 4 slots (~24.8% weight cap each) without churning into noise.
 *     - Ranks leaders by closing pressure + return on opening bars, transitioning to
 *       Merton-Kelly drift / Garman-Klass^(1.45) * Efficiency Ratio * CLV with an excess
 *       volatility penalty once history matures.
 *     - Splits initial entries across two consecutive hourly bars whenever single-bar
 *       constant-product AMM impact exceeds 45 bps, topping up split entries before adding
 *       new symbols.
 *
 *  3. Defensive Bear/Chop Alpha: Unanimous Stop-Sweep GK Liquidation Snapback
 *     - Active strictly outside Macro Bull mode after warmup (`scoredSeq >= 6`).
 *     - Detects systemic liquidation sweeps: fresh 24h market low, >=90% red breadth,
 *       sharp hourly drop, elevated Garman-Klass volatility expansion, and composite
 *       liquidation stress `(-mktR1) * sqrt(mktGkR)`.
 *     - Caps each order's single-leg AMM price impact at 15 bps (`effDepth * 0.0015`)
 *       to match baseline friction (`fee_bps + slippage_bps`), ranks by depth-adjusted
 *       flush magnitude, and exits at the exact next bar open (1-hour snapback) unless
 *       the regime promotes cleanly into Macro Bull.
 *
 *  4. Compliance Safeguard
 *     - Guarantees >= 8 filled trades on quiet 72h regimes via minimal 0.20%-of-equity
 *       round-trip probes on the deepest liquid pool between scored bars 50 and 68.
 *
 * Strictly deterministic: zero randomness, zero wall-clock reads, zero env reads.
 */

import {
  BPS,
  type Bar,
  type BarsState,
  type Batch,
  type OrderInput,
  runBars,
} from './vendor/makefun-bars.ts';

const GK_COEFF = 2 * Math.LN2 - 1;

const CFG = {
  // Macro Bull entry thresholds
  earlyMktR1: 0.010,
  earlyClv: 0.64,
  earlyIdxFloor: 1.008,
  earlyClvRankW: 2.0,

  breakR4: 0.020,
  breakFromLo: 0.028,
  breakSer: 0.34,
  breakHiTol: 1.001,
  breakEmaTol: 1.005,

  // Macro Bull exit & risk control
  bullExitEmaTol: 0.009,
  bullExitR24: -0.005,
  bullExitR48: 0.040,
  bullExitPeakDrop: 0.065,
  failedBreakBars: 12,
  failedBreakStop: 0.020,

  // Leader ranking & AMM execution
  gkExp: 1.45,
  erWeight: 0.8,
  noiseCapRatio: 1.25,
  splitImpBps: 45,

  // Unanimous Stop-Sweep GK Snapback
  snapMinDrop: 0.0145,
  snapMinGkR: 1.75,
  snapMinStress: 0.022,
  snapMaxClv: -0.35,
  snapImpFrac: 0.0015,

  // Compliance guard window (for 72h quiet bear regimes)
  minRequiredTrades: 8,
  probeStartSeq: 50,
  probeEndSeq: 68,
} as const;

type PosMode = 'BULL' | 'SNAP' | 'PROBE';

interface SymMemory {
  readonly symbol: string;
  readonly priceScale: number;
  readonly qtyScale: number;
  readonly priceDiv: number;
  closes: number[];
  highs: number[];
  lows: number[];
  opens: number[];
  gks: number[];
  clvs: number[];
  kama: number;
  emaSlow: number;
  gkSlow: number;
  lastDepth: bigint[] | null;
}

interface ActiveSymBar {
  readonly mem: SymMemory;
  readonly r1: number;
  readonly gk: number;
  readonly gkRat: number;
  readonly clv: number;
}

interface PendingOrder {
  readonly side: 'buy' | 'sell';
  readonly symbol: string;
  readonly amount: bigint;
  readonly tag: 'BULL' | 'SNAP' | 'PROBE' | 'EXIT';
}

function signedEfficiencyRatio(series: readonly number[], window: number): number {
  const n = series.length;
  if (n < 2) return 0;
  const w = Math.min(n - 1, window);
  let path = 0;
  for (let i = n - w; i < n; i++) {
    path += Math.abs(series[i]! - series[i - 1]!);
  }
  return path > 1e-12 ? (series[n - 1]! - series[n - 1 - w]!) / path : 0;
}

function effectiveDepthUnits(depth: readonly bigint[]): number {
  let inv = 0;
  for (const d of depth) {
    const v = Number(d);
    if (v <= 0) return 0;
    inv += 1 / v;
  }
  return inv > 0 ? 1 / inv : 0;
}

function estimateImpactBpsFloat(depth: readonly bigint[], amount: bigint): number {
  const dEff = effectiveDepthUnits(depth);
  return dEff > 0 ? (Number(amount) / dEff) * 10_000 : 9_999;
}

function parseModeFromClientId(clientId: string): PosMode {
  if (clientId.startsWith('s-')) return 'SNAP';
  if (clientId.startsWith('p-')) return 'PROBE';
  return 'BULL';
}

function createStrategy() {
  let initialized = false;
  let sortedSyms: SymMemory[] = [];
  const bySym = new Map<string, SymMemory>();

  // Market index and regime state
  const idxSeries: number[] = [];
  let idxKama = 1.0;
  let idxEmaSlow = 1.0;
  let bull = false;
  let bullPeak = 1.0;
  let bullEntryIdx = 1.0;
  let bullEnterSeq = -999;

  // Position provenance & execution tracking
  const posMode = new Map<string, { mode: PosMode; fillSeq: number }>();
  let filledTotal = 0;
  let orderCounter = 0;

  // Capital-scaled sizing anchors (computed on hello)
  let initEq = 10_000_000_000n;
  let bullMinOrder = 100_000_000n;
  let snapMinOrder = 350_000_000n;
  let probeNotional = 20_000_000n;
  let minNotional = 1_000_000n;

  function initUniverse(state: BarsState): void {
    if (initialized) return;
    initialized = true;

    initEq = BigInt(state.hello.capital.quote_units);
    minNotional = BigInt(state.hello.fees.min_notional_quote_units);
    bullMinOrder = (initEq * 100n) / BPS;
    if (bullMinOrder < minNotional) bullMinOrder = minNotional;
    snapMinOrder = (initEq * 350n) / BPS;
    if (snapMinOrder < minNotional) snapMinOrder = minNotional;
    probeNotional = (initEq * 20n) / BPS;
    if (probeNotional < minNotional * 2n) probeNotional = minNotional * 2n;

    const specs = [...state.hello.symbols].sort((a, b) => (a.symbol < b.symbol ? -1 : a.symbol > b.symbol ? 1 : 0));
    sortedSyms = specs.map((spec) => {
      const mem: SymMemory = {
        symbol: spec.symbol,
        priceScale: spec.price_scale,
        qtyScale: spec.qty_scale,
        priceDiv: 10 ** spec.price_scale,
        closes: [],
        highs: [],
        lows: [],
        opens: [],
        gks: [],
        clvs: [],
        kama: 0,
        emaSlow: 0,
        gkSlow: 0.004,
        lastDepth: null,
      };
      bySym.set(spec.symbol, mem);
      return mem;
    });
  }

  function syncFills(state: BarsState, batch: Batch): void {
    for (const fill of batch.fills) {
      if (fill.status !== 'filled') continue;
      filledTotal += 1;
      if (fill.side === 'buy') {
        if (!posMode.has(fill.symbol)) {
          posMode.set(fill.symbol, {
            mode: parseModeFromClientId(fill.client_id),
            fillSeq: batch.seq,
          });
        }
      }
    }
    for (const sym of [...posMode.keys()]) {
      const pos = state.positions.get(sym);
      if (!pos || pos.qty <= 0n) {
        posMode.delete(sym);
      }
    }
  }

  function onBatch(state: BarsState, batch: Batch): OrderInput[] {
    initUniverse(state);
    syncFills(state, batch);

    const numSyms = sortedSyms.length;
    if (numSyms === 0) return [];

    const reqBroad6 = Math.max(1, Math.ceil(numSyms * 0.80));
    const reqBroad5 = Math.max(1, Math.ceil(numSyms * 0.65));
    const reqWeak = Math.floor(numSyms * 0.45);

    const barMap = new Map<string, Bar>();
    for (const b of batch.bars) {
      barMap.set(b.symbol, b);
    }

    const rets: number[] = [];
    const gkRats: number[] = [];
    const symStats: ActiveSymBar[] = [];
    let redCnt = 0;
    let upCnt = 0;
    let barActive = 0;

    for (const mem of sortedSyms) {
      const b = barMap.get(mem.symbol);
      if (!b) continue;
      barActive += 1;

      const of = Number(b.o) / mem.priceDiv;
      const hf = Number(b.h) / mem.priceDiv;
      const lf = Number(b.l) / mem.priceDiv;
      const cf = Number(b.c) / mem.priceDiv;
      const prev = mem.closes.length > 0 ? mem.closes[mem.closes.length - 1]! : of;

      mem.lastDepth = b.c_depth.map((d) => BigInt(d));
      mem.opens.push(of);
      mem.highs.push(hf);
      mem.lows.push(lf);
      mem.closes.push(cf);

      const u = hf > lf && lf > 0 ? Math.log(hf / lf) : 0;
      const v = of > 0 && cf > 0 ? Math.log(cf / of) : 0;
      const gk = Math.sqrt(Math.max(1e-7, 0.5 * u * u - GK_COEFF * v * v));
      mem.gks.push(gk);

      const clv = hf > lf ? ((cf - lf) - (hf - cf)) / (hf - lf) : 0;
      mem.clvs.push(clv);

      const gkRat = mem.closes.length > 1 ? gk / Math.max(0.002, mem.gkSlow) : 1.0;
      if (mem.closes.length === 1) {
        mem.kama = cf;
        mem.emaSlow = cf;
        mem.gkSlow = gk;
      } else {
        mem.gkSlow = 0.12 * gk + 0.88 * mem.gkSlow;
        const er = Math.abs(signedEfficiencyRatio(mem.closes, 10));
        const sc = (er * (2 / 3 - 2 / 25) + 2 / 25) ** 2;
        mem.kama = mem.kama + sc * (cf - mem.kama);
        mem.emaSlow = (2 / 21) * cf + (19 / 21) * mem.emaSlow;
      }

      const r1 = prev > 0 ? cf / prev - 1 : 0;
      rets.push(r1);
      gkRats.push(gkRat);
      if (r1 < -0.008) redCnt += 1;
      if (r1 > 0) upCnt += 1;
      symStats.push({ mem, r1, gk, gkRat, clv });
    }

    const mktR1 = rets.length > 0 ? rets.reduce((a, x) => a + x, 0) / rets.length : 0;
    const mktGkR = gkRats.length > 0 ? gkRats.reduce((a, x) => a + x, 0) / gkRats.length : 1;
    const avgClv = symStats.length > 0 ? symStats.reduce((a, x) => a + x.clv, 0) / symStats.length : 0;
    const nextIdx = idxSeries.length > 0 ? idxSeries[idxSeries.length - 1]! * (1 + mktR1) : 1 + mktR1;
    idxSeries.push(nextIdx);

    const erIdx = Math.abs(signedEfficiencyRatio(idxSeries, 10));
    const scIdx = (erIdx * (2 / 3 - 2 / 25) + 2 / 25) ** 2;
    idxKama = idxKama + scIdx * (nextIdx - idxKama);
    idxEmaSlow = (2 / 21) * nextIdx + (19 / 21) * idxEmaSlow;

    // Never emit orders during harness warmup bars; only update indicator memory.
    if (state.warmingUp) return [];

    const scoredSeq = batch.seq - state.warmupBars;
    const nIdx = idxSeries.length;
    const hi48 = nIdx > 1 ? Math.max(...idxSeries.slice(Math.max(0, nIdx - 49), nIdx - 1)) : 1.0;
    const lo24 = Math.min(...idxSeries.slice(Math.max(0, nIdx - 25)));
    const prevLo24 = nIdx > 1 ? Math.min(...idxSeries.slice(Math.max(0, nIdx - 25), nIdx - 1)) : 1.0;
    const rFromLo = lo24 > 0 ? nextIdx / lo24 - 1 : 0;
    const r4 = nIdx > 4 ? nextIdx / idxSeries[nIdx - 5]! - 1 : nextIdx - 1;
    const r24 = nIdx > 24 ? nextIdx / idxSeries[nIdx - 25]! - 1 : nextIdx - 1;
    const r48 = nIdx > 48 ? nextIdx / idxSeries[nIdx - 49]! - 1 : nextIdx - 1;
    const s8 = signedEfficiencyRatio(idxSeries, 8);
    const upSlow = sortedSyms.filter((m) => m.closes.length > 0 && m.closes[m.closes.length - 1]! > m.emaSlow).length;

    // Update Macro Bull regime state
    if (!bull) {
      const earlyImpulse =
        scoredSeq >= 1 &&
        scoredSeq <= 2 &&
        barActive >= reqBroad6 &&
        mktR1 > CFG.earlyMktR1 &&
        upCnt >= reqBroad6 &&
        avgClv > CFG.earlyClv &&
        nextIdx > CFG.earlyIdxFloor;

      const breakReversal =
        scoredSeq >= 8 &&
        nextIdx > hi48 * CFG.breakHiTol &&
        r4 > CFG.breakR4 &&
        rFromLo > CFG.breakFromLo &&
        nextIdx > idxEmaSlow * CFG.breakEmaTol &&
        upSlow >= reqBroad5 &&
        s8 > CFG.breakSer;

      if (earlyImpulse || breakReversal) {
        bull = true;
        bullPeak = nextIdx;
        bullEntryIdx = nextIdx;
        bullEnterSeq = batch.seq;
      }
    } else {
      if (nextIdx > bullPeak) bullPeak = nextIdx;
      const macroBreak =
        nextIdx < idxEmaSlow * (1 - CFG.bullExitEmaTol) &&
        upSlow <= reqWeak &&
        r24 < CFG.bullExitR24 &&
        r48 < CFG.bullExitR48;
      const failedBreak =
        batch.seq - bullEnterSeq <= CFG.failedBreakBars &&
        nextIdx < bullEntryIdx * (1 - CFG.failedBreakStop);
      const peakDrop = nextIdx < bullPeak * (1 - CFG.bullExitPeakDrop);
      if (macroBreak || failedBreak || peakDrop) {
        bull = false;
      }
    }

    const proposals: PendingOrder[] = [];
    const sold = new Set<string>();

    // 1. Position Exits
    for (const mem of sortedSyms) {
      const qty = state.positions.get(mem.symbol)?.qty ?? 0n;
      if (qty <= 0n) continue;
      const pm = posMode.get(mem.symbol) ?? { mode: 'BULL' as PosMode, fillSeq: batch.seq };

      if (pm.mode === 'SNAP' || pm.mode === 'PROBE') {
        if (bull && pm.mode === 'SNAP' && mem.closes.length > 0 && mem.closes[mem.closes.length - 1]! > mem.emaSlow) {
          posMode.set(mem.symbol, { mode: 'BULL', fillSeq: pm.fillSeq });
          continue;
        }
        if (batch.seq - pm.fillSeq >= 0) {
          proposals.push({ side: 'sell', symbol: mem.symbol, amount: qty, tag: 'EXIT' });
          sold.add(mem.symbol);
        }
      } else if (!bull) {
        proposals.push({ side: 'sell', symbol: mem.symbol, amount: qty, tag: 'EXIT' });
        sold.add(mem.symbol);
      }
    }

    // 2. Macro Bull Trend Sleeve
    const eq = state.equity;
    let cashLeft = state.cash;
    const maxWeightBps = BigInt(state.hello.caps.max_weight_bps);
    const bullTargetBps = maxWeightBps > 20n ? maxWeightBps - 20n : maxWeightBps;
    const snapCapBps = maxWeightBps > 40n ? maxWeightBps - 40n : maxWeightBps;

    if (bull) {
      const targetSlots = Math.min(4, numSyms, state.hello.caps.max_open_positions);
      const target = (eq * bullTargetBps) / BPS;

      // Top up existing split-entry bull positions before adding new slots
      for (const mem of sortedSyms) {
        if (cashLeft < bullMinOrder || sold.has(mem.symbol)) continue;
        const qty = state.positions.get(mem.symbol)?.qty ?? 0n;
        if (qty === 0n) continue;
        if (posMode.get(mem.symbol)?.mode !== 'BULL') continue;
        const heldVal = state.value(mem.symbol, qty);
        if (heldVal * 10n >= target * 8n) continue;
        const gap = target > heldVal ? target - heldVal : 0n;
        const need = gap < cashLeft ? gap : cashLeft;
        if (need >= bullMinOrder) {
          proposals.push({ side: 'buy', symbol: mem.symbol, amount: need, tag: 'BULL' });
          cashLeft -= need;
        }
      }

      // Open remaining bull slots by institutional CLV (early) or Merton-Kelly efficiency (mature)
      let currentBullSlots = sortedSyms.filter((m) => {
        const qty = state.positions.get(m.symbol)?.qty ?? 0n;
        return qty > 0n && !sold.has(m.symbol) && posMode.get(m.symbol)?.mode === 'BULL';
      }).length;

      if (currentBullSlots < targetSlots && cashLeft >= bullMinOrder) {
        const gkList = sortedSyms.map((m) => m.gkSlow).sort((a, b) => a - b);
        const medGk = gkList[Math.floor(gkList.length / 2)] ?? 0.004;

        const ranked = sortedSyms
          .filter((m) => m.closes.length > 0 && m.lastDepth !== null && (state.positions.get(m.symbol)?.qty ?? 0n) === 0n && !sold.has(m.symbol))
          .map((m) => {
            const len = m.closes.length;
            const rAll = m.closes[0]! > 0 ? m.closes[len - 1]! / m.closes[0]! - 1 : 0;
            const base24 = m.closes[Math.max(0, len - 25)]!;
            const r24s = base24 > 0 ? m.closes[len - 1]! / base24 - 1 : 0;
            const gk = Math.max(0.0028, m.gkSlow);
            const er = Math.abs(signedEfficiencyRatio(m.closes, 12));
            const clv = m.clvs[len - 1] ?? 0;
            let score: number;
            if (len <= 4) {
              score = clv * CFG.earlyClvRankW + Math.max(0, rAll) * 10.0;
            } else {
              const drift = 0.5 * rAll + 0.5 * r24s;
              const noisePenalty = gk > medGk * CFG.noiseCapRatio ? ((medGk * CFG.noiseCapRatio) / gk) ** 2.0 : 1.0;
              score = (drift / gk ** CFG.gkExp) * (0.5 + CFG.erWeight * er) * (0.6 + 0.4 * Math.max(0, clv)) * noisePenalty;
            }
            return { mem: m, score };
          })
          .sort((a, b) => (b.score !== a.score ? b.score - a.score : a.mem.symbol < b.mem.symbol ? -1 : 1));

        for (const cand of ranked) {
          if (currentBullSlots >= targetSlots || cashLeft < bullMinOrder) break;
          let need = target < cashLeft ? target : cashLeft;
          if (cand.mem.lastDepth !== null && estimateImpactBpsFloat(cand.mem.lastDepth, need) > CFG.splitImpBps && need / 2n >= bullMinOrder) {
            need = need / 2n;
          }
          if (need >= bullMinOrder) {
            proposals.push({ side: 'buy', symbol: cand.mem.symbol, amount: need, tag: 'BULL' });
            cashLeft -= need;
            currentBullSlots += 1;
          }
        }
      }
    } else if (scoredSeq >= 6) {
      // 3. Unanimous Systemic Stop-Sweep GK Liquidation Snapback
      const isStopSweep = nextIdx <= prevLo24 * 1.002;
      const isUnanimous = barActive >= 1 && redCnt >= Math.max(1, Math.ceil(barActive * 0.90));
      const stress = -mktR1 * Math.sqrt(Math.max(0, mktGkR));

      if (isStopSweep && isUnanimous && mktR1 < -CFG.snapMinDrop && mktGkR > CFG.snapMinGkR && stress > CFG.snapMinStress) {
        const snapSlots = Math.min(4, numSyms, state.hello.caps.max_open_positions);
        const cands = symStats
          .filter((x) => (state.positions.get(x.mem.symbol)?.qty ?? 0n) === 0n && !sold.has(x.mem.symbol) && x.clv < CFG.snapMaxClv && x.mem.lastDepth !== null)
          .map((x) => {
            const dEff = effectiveDepthUnits(x.mem.lastDepth!);
            const maxAmt = BigInt(Math.floor(dEff * CFG.snapImpFrac));
            const snapScore = -x.r1 * Math.sqrt(Math.min(Number(maxAmt) / 1e9, 2.5));
            return { mem: x.mem, maxAmt, snapScore };
          })
          .filter((x) => x.maxAmt >= snapMinOrder)
          .sort((a, b) => (b.snapScore !== a.snapScore ? b.snapScore - a.snapScore : a.mem.symbol < b.mem.symbol ? -1 : 1));

        for (const cand of cands.slice(0, snapSlots)) {
          if (cashLeft < snapMinOrder) break;
          const cap = (eq * snapCapBps) / BPS;
          const target = cand.maxAmt < cap ? cand.maxAmt : cap;
          const amt = target < cashLeft ? target : cashLeft;
          if (amt >= snapMinOrder) {
            proposals.push({ side: 'buy', symbol: cand.mem.symbol, amount: amt, tag: 'SNAP' });
            cashLeft -= amt;
          }
        }
      }
    }

    // 4. Compliance Safeguard (works for any universe size 1..N)
    if (scoredSeq >= CFG.probeStartSeq && scoredSeq <= CFG.probeEndSeq && filledTotal < CFG.minRequiredTrades && proposals.length === 0) {
      const unheldDeep = sortedSyms
        .filter((m) => state.close(m.symbol) !== null && m.lastDepth !== null && (state.positions.get(m.symbol)?.qty ?? 0n) === 0n)
        .sort((a, b) => effectiveDepthUnits(b.lastDepth!) - effectiveDepthUnits(a.lastDepth!))[0];

      if (unheldDeep && cashLeft >= probeNotional) {
        proposals.push({ side: 'buy', symbol: unheldDeep.symbol, amount: probeNotional, tag: 'PROBE' });
        cashLeft -= probeNotional;
      } else {
        const heldDeep = sortedSyms
          .filter((m) => state.close(m.symbol) !== null && m.lastDepth !== null && (state.positions.get(m.symbol)?.qty ?? 0n) > 0n)
          .sort((a, b) => effectiveDepthUnits(b.lastDepth!) - effectiveDepthUnits(a.lastDepth!))[0];
        if (heldDeep) {
          const qty = state.positions.get(heldDeep.symbol)?.qty ?? 0n;
          const trimQty = qty / 100n;
          if (trimQty > 0n && state.value(heldDeep.symbol, trimQty) >= minNotional) {
            proposals.push({ side: 'sell', symbol: heldDeep.symbol, amount: trimQty, tag: 'EXIT' });
          }
        }
      }
    }

    // 5. Final Strict Cap Enforcement & Wire Formatting (guarantees 0 non-end rejections)
    const out: OrderInput[] = [];
    let buysCommitted = 0n;
    const boughtBySym = new Map<string, bigint>();
    const soldBySym = new Map<string, bigint>();
    const openSet = new Set<string>();
    for (const [sym, pos] of state.positions) {
      if (pos.qty > 0n) openSet.add(sym);
    }

    const maxOrders = state.hello.caps.max_orders_per_bar;
    const maxOpen = state.hello.caps.max_open_positions;
    const baseSlip = state.hello.fees.slippage_bps;

    for (const p of proposals) {
      if (out.length >= maxOrders) break;
      if (state.close(p.symbol) === null) continue;

      if (p.side === 'buy') {
        if (!openSet.has(p.symbol) && openSet.size >= maxOpen) continue;
        const availCash = state.cash - buysCommitted;
        const boughtPrev = boughtBySym.get(p.symbol) ?? 0n;
        const room = state.weightRoom(p.symbol) - boughtPrev;
        let amt = p.amount;
        if (amt > availCash) amt = availCash;
        if (amt > room) amt = room;
        if (amt < minNotional) continue;

        buysCommitted += amt;
        boughtBySym.set(p.symbol, boughtPrev + amt);
        openSet.add(p.symbol);

        const estImp = Number(state.impactBps(p.symbol, amt) ?? 0n);
        const maxSlipBps = Math.min(10_000, Math.max(600, Math.ceil(estImp * 2 + baseSlip + 500)));
        const prefix = p.tag === 'SNAP' ? 's' : p.tag === 'PROBE' ? 'p' : 'b';
        orderCounter += 1;
        out.push({
          side: 'buy',
          symbol: p.symbol,
          notional_quote_units: amt,
          max_slippage_bps: maxSlipBps,
          client_id: `${prefix}-${batch.seq}-${orderCounter}`,
        });
      } else {
        const heldQty = state.positions.get(p.symbol)?.qty ?? 0n;
        const soldPrev = soldBySym.get(p.symbol) ?? 0n;
        const availQty = heldQty - soldPrev;
        const qty = p.amount > availQty ? availQty : p.amount;
        if (qty <= 0n) continue;

        soldBySym.set(p.symbol, soldPrev + qty);
        orderCounter += 1;
        out.push({
          side: 'sell',
          symbol: p.symbol,
          qty,
          max_slippage_bps: 2500,
          client_id: `x-${batch.seq}-${orderCounter}`,
        });
      }
    }

    return out;
  }

  return { onBatch };
}

await runBars(createStrategy());
