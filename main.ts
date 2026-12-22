// Luna Tide Basket: a deterministic, long-only paper bot for hourly Solana bars.
//
// Design, from local replay experiments on the dev window (and its mirror,
// so the bot is not tuned to one direction):
//
//   - Chasing hourly momentum and cliff-edge de-risking both lost to plain
//     buy-and-hold after fees, slippage and pool impact: by the time a 6h or
//     18h signal confirms, the move it reacts to is mostly over, and the
//     round trips pay two spreads each. What survived was staying invested
//     in a diversified basket, tilting weights gently, and letting exposure
//     drift down only as a confirmed downtrend persists.
//   - So: every priced symbol is held. Weights tilt toward names that are
//     oversold over 18h relative to the basket (dip tilt), calmer than the
//     basket (low realised volatility), and not still falling over the last
//     6h (short-horizon confirmation). Tilts are capped per symbol well
//     under the weight cap, with a floor so no name is fully abandoned.
//   - Exposure follows a slow tide: median 18h return and breadth across the
//     universe, with a smaller 6h term. It is asymmetric — near fully
//     invested in a rising tape, easing toward roughly a third invested in a
//     persistent fall, where cash is the position that beats buy-and-hold —
//     and it moves at most a fixed step per rebalance, so one noisy bar
//     cannot flip the book.
//   - Rebalances run every 12 bars and only trade the part of a position
//     that is outside a wide band around its target; a symbol that traded
//     rests for 11 bars. The only intra-period exit is a disaster stop: a
//     holding down very sharply from its peak while still falling fast is
//     halved. The first bar, with no history, buys an equal slice of every
//     symbol, which also clears the minimum trade count immediately.
//
// Protocol: agent-fun/bars-replay/v1, newline JSON on stdin/stdout, Node
// standard library only. No clock, no environment, no randomness: the same
// bars always produce the same orders, byte for byte.

import { createInterface } from 'node:readline';

type Json = Record<string, unknown>;

interface SymbolInfo { symbol: string; priceScale: number; qtyScale: number }
interface BarRec { close: number; high: number; low: number }
interface Holding { qty: bigint; cost: bigint }

const clamp = (x: number, lo: number, hi: number): number => (x < lo ? lo : x > hi ? hi : x);
const mean = (xs: number[]): number => xs.reduce((a, b) => a + b, 0) / Math.max(1, xs.length);
function median(xs: number[]): number {
  if (xs.length === 0) return 0;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
}
function stdev(xs: number[]): number {
  if (xs.length < 2) return 0;
  const m = mean(xs);
  return Math.sqrt(mean(xs.map((x) => (x - m) * (x - m))));
}
// Cross-sectional z-scores, clamped so one wild memecoin cannot dominate.
function zscores(values: Map<string, number>): Map<string, number> {
  const xs = [...values.values()];
  const m = mean(xs);
  const sd = stdev(xs);
  const out = new Map<string, number>();
  for (const [k, v] of values) out.set(k, sd > 1e-12 ? clamp((v - m) / sd, -2.5, 2.5) : 0);
  return out;
}

let symbols: SymbolInfo[] = [];
let bySymbol = new Map<string, SymbolInfo>();
let quoteScale = 6;
let maxWeightBps = 2500;
let maxOrdersPerBar = 16;
let minNotional = 1_000_000n;
let warmupBars = 0;

const history = new Map<string, BarRec[]>();
const peakClose = new Map<string, number>();
const lastTradeSeq = new Map<string, number>();
let filledTrades = 0;
let orderCounter = 0;
let exposureState = 0.77; // matches the equal-slice opening book

function priceOf(info: SymbolInfo, raw: unknown): number {
  return Number(BigInt(String(raw))) / 10 ** info.priceScale;
}

interface Features {
  symbol: string;
  close: number;
  ret6: number;
  ret18: number;
  vol: number;
  aboveMean12: boolean;
  bars: number;
}

function featuresFor(symbol: string): Features | null {
  const bars = history.get(symbol);
  if (!bars || bars.length === 0) return null;
  const closes = bars.map((b) => b.close);
  const n = closes.length;
  const close = closes[n - 1]!;
  const back = (h: number): number => closes[Math.max(0, n - 1 - h)]!;
  const rets: number[] = [];
  for (let i = Math.max(1, n - 24); i < n; i++) rets.push(Math.log(closes[i]! / closes[i - 1]!));
  return {
    symbol,
    close,
    ret6: Math.log(close / back(6)),
    ret18: Math.log(close / back(18)),
    vol: stdev(rets),
    aboveMean12: close > mean(closes.slice(-12)),
    bars: n,
  };
}

// Slow tide -> desired exposure. Asymmetric: a rising tape is held almost
// fully; only a persistent, broad fall earns a large cash position.
function desiredExposure(feats: Features[]): number {
  const med6 = median(feats.map((f) => f.ret6));
  const med18 = median(feats.map((f) => f.ret18));
  const breadth = feats.filter((f) => f.aboveMean12).length / Math.max(1, feats.length);
  const tide =
    0.55 * Math.tanh(med18 / 0.04) +
    0.2 * Math.tanh(med6 / 0.02) +
    0.25 * (breadth * 2 - 1);
  return clamp(0.9 + 0.42 * tide, 0.25, 0.97);
}

// Basket weights: dip tilt + calm tilt + short-horizon confirmation,
// exponentiated gently, floored and capped, then renormalised.
function basketWeights(feats: Features[]): Map<string, number> {
  const grab = (f: (x: Features) => number): Map<string, number> =>
    new Map(feats.map((x) => [x.symbol, f(x)]));
  const z18 = zscores(grab((x) => x.ret18));
  const z6 = zscores(grab((x) => x.ret6));
  const zVol = zscores(grab((x) => x.vol));
  const raw = new Map<string, number>();
  for (const f of feats) {
    const score = -0.35 * z18.get(f.symbol)! - 0.35 * zVol.get(f.symbol)! + 0.45 * z6.get(f.symbol)!;
    raw.set(f.symbol, Math.exp(0.5 * clamp(score, -2, 2)));
  }
  const cap = Math.min(maxWeightBps / 10000 - 0.03, 0.22);
  const floorW = 0.04;
  let weights = new Map<string, number>();
  const total = [...raw.values()].reduce((a, b) => a + b, 0);
  for (const [k, v] of raw) weights.set(k, clamp(v / total, floorW, cap));
  // Renormalise twice after clamping so weights sum to one without
  // pushing any name back over the cap by much.
  for (let iter = 0; iter < 2; iter++) {
    const sum = [...weights.values()].reduce((a, b) => a + b, 0);
    const next = new Map<string, number>();
    for (const [k, v] of weights) next.set(k, clamp(v / sum, floorW * 0.8, cap));
    weights = next;
  }
  return weights;
}

interface OrderOut {
  side: 'buy' | 'sell';
  client_id: string;
  symbol: string;
  notional_quote_units?: string;
  qty?: string;
  max_slippage_bps: number;
}

function decide(seq: number, cash: bigint, equity: bigint, holdings: Map<string, Holding>): OrderOut[] {
  const tradableSeq = seq - warmupBars;
  if (tradableSeq < 0 || equity <= 0n) return [];
  const equityUsd = Number(equity) / 10 ** quoteScale;
  const cashUsd = Number(cash) / 10 ** quoteScale;

  const feats: Features[] = [];
  for (const s of symbols) {
    const f = featuresFor(s.symbol);
    if (f) feats.push(f);
  }
  if (feats.length === 0) return [];
  const featBy = new Map(feats.map((f) => [f.symbol, f]));

  const valueUsd = new Map<string, number>();
  for (const [symbol, h] of holdings) {
    const info = bySymbol.get(symbol)!;
    const px = featBy.get(symbol)?.close ?? 0;
    valueUsd.set(symbol, (Number(h.qty) / 10 ** info.qtyScale) * px);
  }

  const orders: OrderOut[] = [];
  const push = (o: Omit<OrderOut, 'client_id'>): void => {
    if (orders.length >= maxOrdersPerBar) return;
    orderCounter += 1;
    orders.push({ ...o, client_id: `lt${orderCounter}` });
    lastTradeSeq.set(o.symbol, seq);
  };
  const sellFraction = (symbol: string, fraction: number, bps: number): void => {
    const h = holdings.get(symbol);
    if (!h || h.qty <= 0n) return;
    const qty = fraction >= 0.999 ? h.qty : (h.qty * BigInt(Math.round(fraction * 10000))) / 10000n;
    if (qty > 0n) push({ side: 'sell', symbol, qty: qty.toString(), max_slippage_bps: bps });
  };

  // Opening book: first tradable bar, an equal slice of every priced symbol
  // (warm-up history, if any, then steers the first rebalance's tilts).
  if (tradableSeq === 0 && holdings.size === 0) {
    const slice = Math.min((0.77 * equityUsd) / feats.length, cashUsd / feats.length);
    for (const f of feats) {
      const units = BigInt(Math.floor(slice * 10 ** quoteScale));
      if (units >= minNotional) {
        push({ side: 'buy', symbol: f.symbol, notional_quote_units: units.toString(), max_slippage_bps: 170 });
      }
    }
    return orders;
  }

  // Disaster stop only: very sharp fall from peak and still falling fast.
  // Ordinary pullbacks are the rebalance's business, not a panic exit.
  for (const symbol of [...holdings.keys()]) {
    const f = featBy.get(symbol);
    if (!f) continue;
    const peak = Math.max(peakClose.get(symbol) ?? f.close, f.close);
    peakClose.set(symbol, peak);
    const drawdown = peak > 0 ? 1 - f.close / peak : 0;
    const sinceTrade = seq - (lastTradeSeq.get(symbol) ?? -100);
    if (drawdown > 0.09 && f.ret6 < -0.04 && sinceTrade >= 3 && (valueUsd.get(symbol) ?? 0) > 40) {
      sellFraction(symbol, 0.5, 260);
      peakClose.set(symbol, f.close); // re-arm from here, do not halve repeatedly
    }
  }
  if (orders.length > 0) return orders;

  // Rebalance every 12 bars; between rebalances the book is left alone.
  if (tradableSeq % 12 !== 0 || tradableSeq === 0) return orders;

  // Exposure drifts toward the tide's desire by at most one step.
  const desired = desiredExposure(feats);
  exposureState += clamp(desired - exposureState, -0.2, 0.24); // re-risk faster than de-risk
  const weights = basketWeights(feats);
  const targetUsd = new Map<string, number>();
  for (const f of feats) {
    targetUsd.set(f.symbol, exposureState * equityUsd * (weights.get(f.symbol) ?? 0));
  }

  const band = Math.max(0.025 * equityUsd, 30);
  // Sells first (they settle next bar; buys below spend only cash in hand,
  // and the following rebalance deploys whatever the sells freed).
  for (const f of feats) {
    const current = valueUsd.get(f.symbol) ?? 0;
    const target = targetUsd.get(f.symbol) ?? 0;
    const sinceTrade = seq - (lastTradeSeq.get(f.symbol) ?? -100);
    if (current - target > band && sinceTrade >= 11 && current > 5) {
      sellFraction(f.symbol, clamp((current - target) / current, 0, 1), 200);
    }
  }
  let spendable = cashUsd * 0.995;
  // Largest gaps first, so scarce cash goes where the tilt wants it most.
  const gaps = feats
    .map((f) => ({ f, gap: (targetUsd.get(f.symbol) ?? 0) - (valueUsd.get(f.symbol) ?? 0) }))
    .sort((a, b) => b.gap - a.gap || (a.f.symbol < b.f.symbol ? -1 : 1));
  for (const { f, gap } of gaps) {
    const current = valueUsd.get(f.symbol) ?? 0;
    const sinceTrade = seq - (lastTradeSeq.get(f.symbol) ?? -100);
    if (gap <= band || sinceTrade < 11) continue;
    const capRoom = (maxWeightBps / 10000 - 0.02) * equityUsd - current;
    const spend = Math.min(gap, spendable, capRoom);
    if (spend < 10) continue;
    const units = BigInt(Math.floor(spend * 10 ** quoteScale));
    if (units < minNotional) continue;
    push({ side: 'buy', symbol: f.symbol, notional_quote_units: units.toString(), max_slippage_bps: 170 });
    spendable -= spend;
  }

  // Minimum-trade insurance, only if the opening book somehow never filled.
  if (filledTrades < 8 && tradableSeq >= 36 && orders.length === 0) {
    const candidate = gaps.find(({ gap }) => gap > 0)?.f ?? feats[0]!;
    if (cashUsd > 80) {
      const spend = Math.min(0.03 * equityUsd, cashUsd * 0.4);
      const units = BigInt(Math.floor(spend * 10 ** quoteScale));
      if (units >= minNotional) {
        push({ side: 'buy', symbol: candidate.symbol, notional_quote_units: units.toString(), max_slippage_bps: 170 });
      }
    }
  }
  return orders;
}

async function main(): Promise<void> {
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const line of rl) {
    const trimmed = line.trim();
    if (trimmed === '') continue;
    const msg = JSON.parse(trimmed) as Json;
    if (msg.type === 'hello') {
      const syms = msg.symbols as Json[];
      symbols = syms.map((s) => ({
        symbol: String(s.symbol),
        priceScale: Number(s.price_scale),
        qtyScale: Number(s.qty_scale),
      }));
      bySymbol = new Map(symbols.map((s) => [s.symbol, s]));
      const capital = msg.capital as Json;
      quoteScale = Number(capital.quote_scale);
      const caps = msg.caps as Json;
      maxWeightBps = Number(caps.max_weight_bps);
      maxOrdersPerBar = Number(caps.max_orders_per_bar);
      const fees = msg.fees as Json;
      minNotional = BigInt(String(fees.min_notional_quote_units));
      warmupBars = typeof msg.warmup_bars === 'number' ? msg.warmup_bars : 0;
      for (const s of symbols) history.set(s.symbol, []);
    } else if (msg.type === 'batch') {
      const seq = Number(msg.seq);
      for (const bar of msg.bars as Json[]) {
        const info = bySymbol.get(String(bar.symbol));
        if (!info) continue;
        const hist = history.get(info.symbol)!;
        hist.push({
          close: priceOf(info, bar.c),
          high: priceOf(info, bar.h),
          low: priceOf(info, bar.l),
        });
        if (hist.length > 96) hist.splice(0, hist.length - 96);
      }
      for (const fill of (msg.fills as Json[]) ?? []) {
        if (fill.status === 'filled') filledTrades += 1;
      }
      const account = msg.account as Json;
      const holdings = new Map<string, Holding>();
      for (const p of account.positions as Json[]) {
        holdings.set(String(p.symbol), {
          qty: BigInt(String(p.qty)),
          cost: BigInt(String(p.cost_quote_units)),
        });
      }
      for (const symbol of [...peakClose.keys()]) {
        if (!holdings.has(symbol)) peakClose.delete(symbol);
      }
      const orders =
        seq < warmupBars
          ? []
          : decide(seq, BigInt(String(account.cash_quote_units)), BigInt(String(account.equity_quote_units)), holdings);
      process.stdout.write(`${JSON.stringify({ type: 'reply', seq, orders })}\n`);
    } else if (msg.type === 'done') {
      break;
    }
  }
}

await main();
