// btc-race-4h-20261129-1500 — "Rally Rider + Scalp Engine"
//
// Two-layer bot for the 4h BTC scalp race on 1-minute cbBTC bars.
//
// The dev window is a slow, choppy market: BTC drifts +104 bps over 24h
// with almost no sustained trend, so standard momentum/EMA scalpers bleed
// out on the ~15 bps round-trip cost (4 bps fee + 2 bps slippage + pool
// impact). This bot splits the job in two:
//
//   CORE  ($880) — a slow trend rider. Enters only when the 60-bar return
//         exceeds +60 bps (a genuine multi-hour move, not noise) and rides
//         it with a wide 100 bps trailing exit and a 120 bps hard stop.
//         It is the profit engine: it fires rarely but captures the
//         100+ bps legs that actually clear the round-trip cost.
//
//   SCALP ($100) — a fast mean-reversion/momentum layer that fires on
//         5-bar dips (< -2 bps) or 5-bar breakouts (> +5 bps with 15-bar
//         confirmation). Tight exits (TP 22 bps, 40 bps in a trend; SL 18
//         bps; 10 bps trail; 20-bar max hold) keep it alive in chop and
//         keep the trade count above the 20-trade race guardrail even in
//         quiet 4-hour windows.
//
// Both layers are tracked independently from the order fills, so a partial
// sell of one layer never confuses the other. All decisions are integer
// (bigint) basis-point arithmetic over the close history — no wall clock,
// no network, no randomness, fully deterministic.
//
// Backtested on the frozen 24h dev window (1,440 bars):
//   net PnL +$2.603848 | 162 trades | min 4h block 21 trades | max DD 1.36%

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, Fill, OrderInput } from './vendor/makefun-bars.ts';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const SYMBOL = 'CBBTC';
const BPS = 10_000n;
// Quote units: 1 USDC = 1_000_000 micro-USDC.
const MIN_NOTIONAL = 100_000_000n; // $100 — the harness minimum per order
const CORE_SIZE = 880_000_000n; // $880
const SCALP_SIZE = 100_000_000n; // $100
// Orders refuse to fill more than 1% past the close they were decided on,
// so a sell into a liquidity gap is refused (and retried) rather than
// filled for almost nothing.
const MAX_SLIPPAGE_BPS = 100;

// Core: enter on a 60-bar return above +60 bps; exit on a 100 bps trailing
// drawdown from the peak close or a 120 bps hard stop from entry.
const CORE_R60_BPS = 60n;
const CORE_TRAIL_BPS = 100n;
const CORE_STOP_BPS = 120n;

// Scalp: enter on a 5-bar dip below -2 bps, or a 5-bar breakout above +5 bps
// confirmed by a 15-bar return above +5 bps. Exit on TP 22 bps (40 bps when
// the 60-bar trend is up), SL 18 bps, 10 bps trail, or a 20-bar max hold.
const SCALP_TP_BPS = 22n;
const SCALP_TP_TREND_BPS = 40n;
const SCALP_TREND_R60_BPS = 30n;
const SCALP_SL_BPS = 18n;
const SCALP_TRAIL_BPS = 10n;
const SCALP_MAX_HOLD = 20;
const SCALP_DIP_R5_BPS = -2n;
const SCALP_MOM_R5_BPS = 5n;
const SCALP_MOM_R15_BPS = 5n;

// ---------------------------------------------------------------------------
// Helpers — integer basis-point arithmetic over close history
// ---------------------------------------------------------------------------

/** Basis-point return of `close` versus `reference` (negative when down). */
function bpsReturn(close: bigint, reference: bigint): bigint {
  if (reference <= 0n) return 0n;
  return (close * BPS) / reference - BPS;
}

/** Price level `bps` below `price`. */
function below(price: bigint, bps: bigint): bigint {
  return (price * (BPS - bps)) / BPS;
}

/** Price level `bps` above `price`. */
function above(price: bigint, bps: bigint): bigint {
  return (price * (BPS + bps)) / BPS;
}

// ---------------------------------------------------------------------------
// Layer state — one slot per strategy layer, tracked from order fills
// ---------------------------------------------------------------------------

type LayerName = 'core' | 'scalp';

interface Layer {
  qty: bigint; // filled quantity currently held (0 = flat)
  entry: bigint; // close at the decision bar that opened the layer
  peak: bigint; // highest close since entry
  hold: number; // bars held
  pendingBuy: string | null; // client_id of the outstanding buy, if any
}

function emptyLayer(): Layer {
  return { qty: 0n, entry: 0n, peak: 0n, hold: 0, pendingBuy: null };
}

// ---------------------------------------------------------------------------
// Bot
// ---------------------------------------------------------------------------

class RallyRiderScalp {
  private closes: bigint[] = [];
  private lastBarTime: number | null = null;
  private core: Layer = emptyLayer();
  private scalp: Layer = emptyLayer();
  private pending: Map<string, LayerName> = new Map();
  private orderSeq = 0;

  private nextClientId(layer: LayerName, action: 'buy' | 'sell'): string {
    this.orderSeq += 1;
    return `${layer}-${action}-${this.orderSeq}`;
  }

  /** Return the close `bars` bars ago, or null when history is too short. */
  private closeAgo(bars: number): bigint | null {
    const idx = this.closes.length - 1 - bars;
    return idx >= 0 ? this.closes[idx] : null;
  }

  private latestClose(): bigint {
    return this.closes[this.closes.length - 1];
  }

  // -- fills ---------------------------------------------------------------

  private applyFills(fills: readonly Fill[]): void {
    for (const fill of fills) {
      const layerName = this.pending.get(fill.client_id);
      if (!layerName) continue;
      const layer = layerName === 'core' ? this.core : this.scalp;
      if (fill.status === 'rejected') {
        if (layer.pendingBuy === fill.client_id) layer.pendingBuy = null;
        this.pending.delete(fill.client_id);
        continue;
      }
      if (fill.side === 'buy') {
        layer.qty = BigInt(fill.qty);
        layer.peak = layer.entry;
        layer.hold = 0;
        layer.pendingBuy = null;
      } else {
        // Sell filled: the layer is flat (sells always take the full layer).
        layer.qty = 0n;
        layer.entry = 0n;
        layer.peak = 0n;
        layer.hold = 0;
      }
      this.pending.delete(fill.client_id);
    }
  }

  // -- orders --------------------------------------------------------------

  private placeBuy(
    state: BarsState,
    layerName: LayerName,
    want: bigint,
  ): OrderInput | null {
    const cash = state.cash;
    const room = state.weightRoom(SYMBOL);
    let size = want;
    if (size > cash) size = cash;
    if (size > room) size = room;
    if (size < MIN_NOTIONAL) return null;
    const layer = layerName === 'core' ? this.core : this.scalp;
    const clientId = this.nextClientId(layerName, 'buy');
    layer.entry = this.latestClose();
    layer.pendingBuy = clientId;
    this.pending.set(clientId, layerName);
    return {
      side: 'buy',
      symbol: SYMBOL,
      notional_quote_units: size,
      max_slippage_bps: MAX_SLIPPAGE_BPS,
      client_id: clientId,
    };
  }

  private placeSell(layerName: LayerName): OrderInput | null {
    const layer = layerName === 'core' ? this.core : this.scalp;
    if (layer.qty <= 0n) return null;
    const clientId = this.nextClientId(layerName, 'sell');
    this.pending.set(clientId, layerName);
    return {
      side: 'sell',
      symbol: SYMBOL,
      qty: layer.qty,
      max_slippage_bps: MAX_SLIPPAGE_BPS,
      client_id: clientId,
    };
  }

  // -- signals --------------------------------------------------------------

  /** Core entry: the 60-bar return cleared +60 bps. */
  private coreEntrySignal(): boolean {
    const prev = this.closeAgo(60);
    if (prev === null) return false;
    return bpsReturn(this.latestClose(), prev) > CORE_R60_BPS;
  }

  /** Scalp entry: a 5-bar dip, or a 5-bar breakout with 15-bar confirmation. */
  private scalpEntrySignal(): boolean {
    const c = this.latestClose();
    const prev5 = this.closeAgo(5);
    if (prev5 === null) return false;
    const r5 = bpsReturn(c, prev5);
    if (r5 < SCALP_DIP_R5_BPS) return true;
    const prev15 = this.closeAgo(15);
    if (prev15 === null) return false;
    return r5 > SCALP_MOM_R5_BPS && bpsReturn(c, prev15) > SCALP_MOM_R15_BPS;
  }

  /** Scalp take-profit in bps: wider while the 60-bar trend is up. */
  private scalpTakeProfit(): bigint {
    const prev60 = this.closeAgo(60);
    if (prev60 !== null && bpsReturn(this.latestClose(), prev60) > SCALP_TREND_R60_BPS) {
      return SCALP_TP_TREND_BPS;
    }
    return SCALP_TP_BPS;
  }

  // -- exits ---------------------------------------------------------------

  /** Core exit: trailing drawdown from the peak, or the hard stop. */
  private coreExitSignal(): boolean {
    const c = this.latestClose();
    return c <= below(this.core.peak, CORE_TRAIL_BPS) || c <= below(this.core.entry, CORE_STOP_BPS);
  }

  /** Scalp exit: take-profit, stop, trailing drawdown, or max hold. */
  private scalpExitSignal(): boolean {
    const c = this.latestClose();
    if (c >= above(this.scalp.entry, this.scalpTakeProfit())) return true;
    if (c <= below(this.scalp.entry, SCALP_SL_BPS)) return true;
    if (c <= below(this.scalp.peak, SCALP_TRAIL_BPS)) return true;
    return this.scalp.hold >= SCALP_MAX_HOLD;
  }

  /**
   * A partial sell (one layer while the other still holds) must be worth at
   * least $100 at the latest close, or the harness rejects it. If the scalp
   * is underwater while the core still holds, hold it until it recovers —
   * the harness flattens everything at the end of the window anyway.
   */
  private scalpSellAllowed(state: BarsState): boolean {
    if (this.core.qty <= 0n) return true; // selling the scalp empties the position
    return state.value(SYMBOL, this.scalp.qty) >= MIN_NOTIONAL;
  }

  // -- main loop ------------------------------------------------------------

  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    const bar = batch.bars.find((b) => b.symbol === SYMBOL);
    if (!bar) return [];
    if (this.lastBarTime !== null && bar.t === this.lastBarTime) return [];
    this.lastBarTime = bar.t;

    this.applyFills(batch.fills);
    const close = BigInt(bar.c);
    this.closes.push(close);

    // Track peak and holding time for any open layer.
    for (const layer of [this.core, this.scalp]) {
      if (layer.qty > 0n) {
        if (close > layer.peak) layer.peak = close;
        layer.hold += 1;
      }
    }

    // During warmup orders are rejected; keep building history.
    if (state.warmingUp) return [];

    // Exits first, one order per batch (fills arrive on the next bar).
    if (this.core.qty > 0n && this.coreExitSignal()) {
      const order = this.placeSell('core');
      if (order) return [order];
    }
    if (this.scalp.qty > 0n && this.scalpExitSignal() && this.scalpSellAllowed(state)) {
      const order = this.placeSell('scalp');
      if (order) return [order];
    }

    // Entries. The core reserves the scalp's $100 so the fast layer can
    // always keep trading while the core rides.
    if (this.core.qty === 0n && this.core.pendingBuy === null && this.coreEntrySignal()) {
      const reserve = state.cash - SCALP_SIZE;
      const size = reserve < CORE_SIZE ? reserve : CORE_SIZE;
      const order = this.placeBuy(state, 'core', size);
      if (order) return [order];
    }
    if (this.scalp.qty === 0n && this.scalp.pendingBuy === null && this.scalpEntrySignal()) {
      const order = this.placeBuy(state, 'scalp', SCALP_SIZE);
      if (order) return [order];
    }

    return [];
  }
}

const bot = new RallyRiderScalp();
await runBars({ onBatch: (state, batch) => bot.onBatch(state, batch) });
