/* eslint-disable @typescript-eslint/no-explicit-any */
// 4H MACD cross — what the second table lists.
//
// A cross is the MACD line going through its signal line (`ta.macd` with the
// chart's default 12 / 26 / 9): up is a LONG, down is a SHORT. It is read off
// closed 4h candles only, and only counts on one of the last MACD_CROSS_BARS of
// them — older than that and the move is already under way.

import { barsSinceCross, emaSeries } from "./indicators";
import type { Side } from "./watchlist";

export const MACD_INTERVAL = "4h";
export const MACD_INTERVAL_LABEL = "4H";
export const MACD_CANDLE_MS = 4 * 60 * 60_000;
/** Top of Binance's weight-2 klines bucket; plenty for the EMAs to settle. */
export const MACD_KLINE_LIMIT = 499;

export const MACD_FAST = 12;
export const MACD_SLOW = 26;
export const MACD_SIGNAL = 9;
/** A cross counts if it landed on one of the last this-many closed candles. */
export const MACD_CROSS_BARS = 2;

export interface MacdCross {
  side: Side;
  /** Closed 4h candles since the cross (0 = the last closed one). */
  barsAgo: number;
  macd: number;
  signal: number;
}

/**
 * The fresh cross in a FULL 4h kline series (forming candle dropped here), or
 * null when there is none or too little history. If it crossed twice inside
 * the window, the latest one wins.
 */
export function macdCross(klines: any[]): MacdCross | null {
  const closes = klines.slice(0, -1).map((k: any) => parseFloat(k[4]));
  const fast = emaSeries(closes, MACD_FAST);
  const slow = emaSeries(closes, MACD_SLOW);
  // `emaSeries` can't start on a NaN, so the warm-up is cut off first.
  const macd = closes.map((_, i) => fast[i] - slow[i]).slice(MACD_SLOW - 1);
  const signal = emaSeries(macd, MACD_SIGNAL);

  const last = macd.length - 1;
  const { side, barsSince } = barsSinceCross(macd, signal, last);
  if (side == null || barsSince == null || barsSince >= MACD_CROSS_BARS) {
    return null;
  }
  return {
    side: side === "UP" ? "LONG" : "SHORT",
    barsAgo: barsSince,
    macd: macd[last],
    signal: signal[last],
  };
}
