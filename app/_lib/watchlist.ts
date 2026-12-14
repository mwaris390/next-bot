/* eslint-disable @typescript-eslint/no-explicit-any */
// EMA + KST + StochRSI scanner on INTERVAL (1h) candles — a port of
// indicator.pine ("EKS Signals + Composite Score").
//
// PART A (EKS) is below; PART B (the composite score and its BUY / SELL state
// machine) lives in ./composite-score and rides along on every reading.
//
// Four conditions, all read off closed candles:
//
//   EMA   — EMA 50 above EMA 200 (long) / below (short).
//   KST   — KST above its signal (long) / below (short). Its state, not a cross.
//   STOCH — StochRSI %K aligned with the trade and on the near side of the
//           mid level: %K > %D and %K < STOCH_MID for a long, %K < %D and
//           %K > STOCH_MID for a short.
//   NEAR  — the close sits ON the trade's side of EMA 50 or EMA 200 and within
//           NEAR_PCT % of it: at or just above for a long, at or just below for
//           a short.
//
// A SIGNAL is the Pine triangle: the first closed candle on which all four
// hold (the candle before did not). It counts for SIGNAL_BARS closed candles
// — older than that and the entry is gone.
//
// A coin's side is its signal's side when it has one, otherwise the side its
// EMAs are stacked on. The page puts fresh signals in the first table and
// coins one condition short of a signal in the second.
//
// The 1h compression and CEB-X read (./hourly-context) ride along as badges —
// context only, never a gate.
//
// Volume and volatility are filters here, not ranking hints: a coin has to be
// liquid and actually moving (against the scan's own median ATR%) to be shown
// at all, because the quiet ones that tick every box are the ones drifting
// sideways. That cut is made by the page, which has the median.
//
// ─────────────────────────── ONE CLOCK ───────────────────────────
// Everything reads the LAST CLOSED candle, so a reading is final and holds
// until the next close. Callers pass the full Binance kline array; the forming
// candle (always last) is dropped here and nowhere else.

import { type CompositeScore, compositeScore } from "./composite-score";
import { type CebX, type Compression, cebX, compression } from "./hourly-context";
import {
  atrSeries,
  barsSinceCross,
  emaSeries,
  rocSeries,
  rsiSeries,
  smaSeries,
  stochSeries,
} from "./indicators";

// ─────────────────────────── PARAMETERS ───────────────────────────

/** The scanner's timeframe (the Pine script's locked Signal Timeframe). */
export const INTERVAL = "1h";
export const CANDLE_MS = 60 * 60_000;
export const INTERVAL_LABEL = "1H";

export const EMA_FAST = 50;
export const EMA_SLOW = 200;
export const EMAS = [EMA_FAST, EMA_SLOW] as const;
export type EmaLength = (typeof EMAS)[number];

/** "Near" an EMA: close on the trade's side of it, at most this % away. */
export const NEAR_PCT = 1.0;

/** ATR is only a ruler for the volatility filter. */
export const ATR_LENGTH = 14;

/** KST 8 12 18 24 / 8 8 8 12 / signal 7. */
export const KST_ROC = [8, 12, 18, 24] as const;
export const KST_SMA = [8, 8, 8, 12] as const;
export const KST_SIGNAL = 7;
/** Market-bias only: a KST cross this many closed candles old is "fresh". */
export const KST_CROSS_BARS = 5;

/** Stoch RSI: K 3, D 3, RSI 14, Stoch 14. */
export const STOCH_K = 3;
export const STOCH_D = 3;
export const STOCH_RSI_LENGTH = 14;
export const STOCH_LENGTH = 14;
/** Long needs %K below this, short needs it above (Pine's "Mid Level"). */
export const STOCH_MID = 50;

/** A signal counts if it fired on one of the last this-many closed candles. */
export const SIGNAL_BARS = 3;

/** The four conditions, in column order. */
export const CRITERIA = ["ema", "kst", "stoch", "near"] as const;
export type Criterion = (typeof CRITERIA)[number];

/** Enough bars for EMA 200 to exist at all. */
export const MIN_CANDLES = 220;

/** 24 × 1h = the 24h window for volume and change, on closed candles only. */
export const DAY_BARS = (24 * 60 * 60_000) / CANDLE_MS;

export type Side = "LONG" | "SHORT";

export interface EmaTouch {
  length: EmaLength;
  value: number;
  /** (Close − EMA) / EMA in %, signed: positive above, negative below. */
  distancePct: number;
}

export interface Signal {
  side: Side;
  /** Closed candles since it fired (0 = the last closed one). */
  barsAgo: number;
  /** All four conditions still hold on the last closed candle. */
  holding: boolean;
}

export interface Reading {
  side: Side;
  /** Each condition, for `side`, on the last closed candle. */
  criteria: Record<Criterion, boolean>;
  /** The latest signal from the last SIGNAL_BARS closed candles, if any. */
  signal: Signal | null;
  /** PART B: composite score, its signal line, and the latest BUY / SELL. */
  composite: CompositeScore;
  /** KST above its signal right now. */
  kstAbove: boolean;
  /** Market bias: closed candles since the latest KST cross, and its side. */
  kstBarsAgo: number | null;
  kstCrossSide: Side | null;
  kst: number;
  kstSignal: number;
  stochK: number;
  stochD: number;
  ema50: number;
  ema200: number;
  /** Both EMAs, nearest to the close first. */
  touches: EmaTouch[];
  closedPrice: number;
  atrPercent: number;
  /** Quote volume of the last DAY_BARS closed candles. */
  volume24h: number;
  /** Close-to-close % over the last DAY_BARS closed candles. */
  change24h: number;
}

function kstSeries(closes: number[]): { kst: number[]; signal: number[] } {
  const legs = KST_ROC.map((rocLength, index) =>
    smaSeries(rocSeries(closes, rocLength), KST_SMA[index]),
  );

  const kst = new Array<number>(closes.length).fill(NaN);
  for (let i = 0; i < closes.length; i++) {
    let total = 0;
    let complete = true;
    for (let leg = 0; leg < legs.length; leg++) {
      const value = legs[leg][i];
      if (!Number.isFinite(value)) {
        complete = false;
        break;
      }
      total += (leg + 1) * value; // weights 1, 2, 3, 4
    }
    if (complete) kst[i] = total;
  }

  return { kst, signal: smaSeries(kst, KST_SIGNAL) };
}

/** `k = sma(stoch(rsi, rsi, rsi, 14), 3)`, `d = sma(k, 3)`. */
function stochRsiSeries(closes: number[]): { k: number[]; d: number[] } {
  const rsi = rsiSeries(closes, STOCH_RSI_LENGTH);
  const k = smaSeries(stochSeries(rsi, STOCH_LENGTH), STOCH_K);
  return { k, d: smaSeries(k, STOCH_D) };
}

/**
 * Reads the last closed candle of a FULL kline series, as Binance returns it —
 * the forming candle is dropped here. Null when there isn't enough history.
 */
export function evaluate(klines: any[]): Reading | null {
  const bars = klines.slice(0, -1);
  if (bars.length < MIN_CANDLES) return null;

  const highs = bars.map((k: any) => parseFloat(k[2]));
  const lows = bars.map((k: any) => parseFloat(k[3]));
  const closes = bars.map((k: any) => parseFloat(k[4]));
  const volumes = bars.map((k: any) => parseFloat(k[5]));

  const last = bars.length - 1;
  const closedPrice = closes[last];
  const volume24h = bars
    .slice(-DAY_BARS)
    .reduce((sum: number, k: any) => sum + parseFloat(k[7]), 0);
  const dayAgo = closes[last - DAY_BARS];

  const ema50 = emaSeries(closes, EMA_FAST);
  const ema200 = emaSeries(closes, EMA_SLOW);
  const atr = atrSeries(highs, lows, closes, ATR_LENGTH)[last];
  const { kst, signal: kstSig } = kstSeries(closes);
  const { k, d } = stochRsiSeries(closes);
  if (
    ![ema50[last], ema200[last], atr, kst[last], kstSig[last], k[last], d[last]].every(
      Number.isFinite,
    ) ||
    atr <= 0
  ) {
    return null;
  }

  /** Each condition for `side` on bar `i`. NaN compares false, like Pine's na. */
  const conditionsAt = (side: Side, i: number): Record<Criterion, boolean> => {
    const c = closes[i];
    const near = (ema: number) =>
      side === "LONG"
        ? c >= ema && c - ema <= (ema * NEAR_PCT) / 100
        : c <= ema && ema - c <= (ema * NEAR_PCT) / 100;
    return side === "LONG"
      ? {
          ema: ema50[i] > ema200[i],
          kst: kst[i] > kstSig[i],
          stoch: k[i] > d[i] && k[i] < STOCH_MID,
          near: near(ema50[i]) || near(ema200[i]),
        }
      : {
          ema: ema50[i] < ema200[i],
          kst: kst[i] < kstSig[i],
          stoch: k[i] < d[i] && k[i] > STOCH_MID,
          near: near(ema50[i]) || near(ema200[i]),
        };
  };
  const allAt = (side: Side, i: number) =>
    i >= 0 && CRITERIA.every((c) => conditionsAt(side, i)[c]);

  // The Pine triangle: first candle of the condition. Newest first.
  let signal: Signal | null = null;
  for (let ago = 0; ago < SIGNAL_BARS && !signal; ago++) {
    const i = last - ago;
    for (const side of ["LONG", "SHORT"] as const) {
      if (allAt(side, i) && !allAt(side, i - 1)) {
        signal = { side, barsAgo: ago, holding: allAt(side, last) };
        break;
      }
    }
  }

  const composite = compositeScore(highs, lows, closes, volumes, SIGNAL_BARS);
  if (!composite) return null;

  const side: Side =
    signal?.side ??
    composite.signal?.side ??
    (ema50[last] >= ema200[last] ? "LONG" : "SHORT");

  const cross = barsSinceCross(kst, kstSig, last);
  const kstCrossSide: Side | null =
    cross.side === "UP" ? "LONG" : cross.side === "DOWN" ? "SHORT" : null;

  const touches = EMAS.map((length, i) => {
    const value = i === 0 ? ema50[last] : ema200[last];
    return { length, value, distancePct: ((closedPrice - value) / value) * 100 };
  }).sort((a, b) => Math.abs(a.distancePct) - Math.abs(b.distancePct));

  return {
    side,
    criteria: conditionsAt(side, last),
    signal,
    composite,
    kstAbove: kst[last] > kstSig[last],
    kstBarsAgo: cross.barsSince,
    kstCrossSide,
    kst: kst[last],
    kstSignal: kstSig[last],
    stochK: k[last],
    stochD: d[last],
    ema50: ema50[last],
    ema200: ema200[last],
    touches,
    closedPrice,
    atrPercent: (atr / closedPrice) * 100,
    volume24h,
    change24h: ((closedPrice - dayAgo) / dayAgo) * 100,
  };
}

// ─────────────────────────── 1H CONTEXT ───────────────────────────

export interface HourlyContext {
  /** 1h compression on the last closed bar (badge only). */
  compression: Compression;
  /** 1h CEB-X breakout / fakeout events (badge only). */
  ceb: CebX;
}

/**
 * Compression + CEB-X off a FULL 1h kline series (forming candle dropped
 * here). Heavier than `evaluate`, so the page only runs it on shown rows.
 */
export function hourlyContext(klines: any[]): HourlyContext {
  const bars = klines.slice(0, -1);
  const highs = bars.map((k: any) => parseFloat(k[2]));
  const lows = bars.map((k: any) => parseFloat(k[3]));
  const closes = bars.map((k: any) => parseFloat(k[4]));
  return {
    compression: compression(highs, lows, closes),
    ceb: cebX(highs, lows, closes),
  };
}
