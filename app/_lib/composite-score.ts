// Composite Score — a port of PART B of indicator.pine ("EKS + CompScore").
//
//   T = tanh((close − EMA 50) / stdev(close, 50))          trend
//   M = tanh((KST − signal) / stdev(KST − signal, 20))     momentum
//   S = (StochRSI %K − 50) / 50                            timing
//   C = 1 + tanh(ln RVOL)                                  volume
//   score = 100 × clamp(C × (0.4 T + 0.4 M + 0.2 S), −1, 1)
//
// BUY / SELL come out of the Pine script's simulated position state machine,
// replayed bar by bar over the closed candles: a setup only prints when the
// simulated position allows it (flat or reversing) and the cooldown since the
// last exit on that side has run out. The ATR stop / target live inside that
// simulation because they decide when a position exits — they are never shown
// (the user places stops on the chart).
//
// BUY / SELL also need the pane KST (PART A's 8 12 18 24 / signal 7, passed in
// by the caller — not the score's own 10 15 20 30 KST) on the trade's side of
// its signal: Pine's "Require KST direction" input, on by default.
//
// Callers pass CLOSED bars only (forming candle already dropped). The HTF
// filter is off by default in the Pine script, so it isn't ported.

import {
  atrSeries,
  emaSeries,
  rocSeries,
  rsiSeries,
  smaSeries,
  stdevSeries,
  stochSeries,
} from "./indicators";

// ─────────────────────────── PARAMETERS (Pine defaults) ───────────────────────────

export const CS_EMA = 50;
export const CS_KST_ROC = [10, 15, 20, 30] as const;
export const CS_KST_SMA = [10, 10, 10, 15] as const;
export const CS_KST_SIGNAL = 9;
export const CS_KST_NORM = 20;

export const CS_RSI = 14;
export const CS_STOCH = 14;
export const CS_K_SMOOTH = 3;
/** No long while %K is at or above this; no short at or below the mirror. */
export const CS_K_MAX_LONG = 80;
export const CS_K_MIN_SHORT = 20;

export const CS_RVOL_LEN = 20;
export const CS_MIN_RVOL = 1.2;

export const CS_W_TREND = 0.4;
export const CS_W_MOMENTUM = 0.4;
export const CS_W_TIMING = 0.2;

export const CS_ENTRY = 30;
export const CS_STRONG = 60;
export const CS_SIG_LEN = 5;
export const CS_COOLDOWN = 3;

const CS_ATR = 14;
const CS_SL_MULT = 1.5;
const CS_TP_MULT = 3.0;

export type ScoreSide = "LONG" | "SHORT";

export interface ScoreSignal {
  side: ScoreSide;
  /** Closed candles since BUY / SELL printed (0 = the last closed one). */
  barsAgo: number;
  /** The simulated position from that entry is still open. */
  open: boolean;
}

export interface CompositeScore {
  score: number;
  signalLine: number;
  rvol: number;
  /** Simulated position on the last closed candle: 1 long, −1 short, 0 flat. */
  position: -1 | 0 | 1;
  /** Latest BUY / SELL within `withinBars` closed candles, newest first. */
  signal: ScoreSignal | null;
}

const fDiv = (a: number, b: number) => (!Number.isFinite(b) || b === 0 ? 0 : a / b);

/** `ta.ema` over a series with a NaN warm-up: seeded on the first full window. */
function emaSkipNa(values: number[], period: number): number[] {
  const out = new Array<number>(values.length).fill(NaN);
  const alpha = 2 / (period + 1);
  let prev = NaN;
  let seed: number[] = [];
  for (let i = 0; i < values.length; i++) {
    const v = values[i];
    if (!Number.isFinite(v)) {
      if (!Number.isFinite(prev)) seed = [];
      continue;
    }
    if (!Number.isFinite(prev)) {
      seed.push(v);
      if (seed.length === period) {
        prev = seed.reduce((s, x) => s + x, 0) / period;
        out[i] = prev;
      }
      continue;
    }
    prev = alpha * v + (1 - alpha) * prev;
    out[i] = prev;
  }
  return out;
}

function csKstSeries(closes: number[]): number[] {
  const legs = CS_KST_ROC.map((roc, i) => smaSeries(rocSeries(closes, roc), CS_KST_SMA[i]));
  return closes.map((_, i) =>
    legs.reduce((sum, leg, w) => sum + (w + 1) * leg[i], 0),
  );
}

export function compositeScore(
  highs: number[],
  lows: number[],
  closes: number[],
  volumes: number[],
  /** PART A's KST and its signal line, aligned with `closes`. */
  paneKst: number[],
  paneKstSig: number[],
  withinBars: number,
): CompositeScore | null {
  const n = closes.length;
  const last = n - 1;

  const emaLine = emaSeries(closes, CS_EMA);
  const priceSd = stdevSeries(closes, CS_EMA);

  const kst = csKstSeries(closes);
  const kstSig = smaSeries(kst, CS_KST_SIGNAL);
  const kstDiff = kst.map((v, i) => v - kstSig[i]);
  const kstDiffSd = stdevSeries(kstDiff, CS_KST_NORM);

  const stochK = smaSeries(stochSeries(rsiSeries(closes, CS_RSI), CS_STOCH), CS_K_SMOOTH);
  const volSma = smaSeries(volumes, CS_RVOL_LEN);
  const atr = atrSeries(highs, lows, closes, CS_ATR);

  const wSum = CS_W_TREND + CS_W_MOMENTUM + CS_W_TIMING;
  const score = new Array<number>(n).fill(NaN);
  const rvol = new Array<number>(n).fill(1);
  const volOk = new Array<boolean>(n).fill(true);

  for (let i = 0; i < n; i++) {
    const T = Math.tanh(fDiv(closes[i] - emaLine[i], priceSd[i]));
    const M = Math.tanh(fDiv(kstDiff[i], kstDiffSd[i]));
    const S = (stochK[i] - 50) / 50;

    const avgVol = i > 0 ? volSma[i - 1] : NaN; // ta.sma(volume, 20)[1]
    const noVol = !Number.isFinite(volumes[i]) || !Number.isFinite(avgVol) || avgVol === 0;
    rvol[i] = noVol ? 1 : volumes[i] / avgVol;
    volOk[i] = noVol || rvol[i] >= CS_MIN_RVOL;
    const C = 1 + Math.tanh(Math.log(Math.max(rvol[i], 0.01)));

    const raw = C * fDiv(CS_W_TREND * T + CS_W_MOMENTUM * M + CS_W_TIMING * S, wSum);
    if (Number.isFinite(raw)) score[i] = 100 * Math.max(-1, Math.min(1, raw));
  }

  const sigLine = emaSkipNa(score, CS_SIG_LEN);
  if (!Number.isFinite(score[last]) || !Number.isFinite(sigLine[last])) return null;

  // Pine crossover: x > y and x[1] <= y[1] (na compares false).
  const crossOver = (i: number, a: number[], b: number | number[]) => {
    const bi = typeof b === "number" ? b : b[i];
    const bp = typeof b === "number" ? b : b[i - 1];
    return a[i] > bi && a[i - 1] <= bp;
  };
  const crossUnder = (i: number, a: number[], b: number | number[]) => {
    const bi = typeof b === "number" ? b : b[i];
    const bp = typeof b === "number" ? b : b[i - 1];
    return a[i] < bi && a[i - 1] >= bp;
  };
  const neg = -CS_ENTRY;

  // ── Position state machine, on bar close ──
  let pos: -1 | 0 | 1 = 0;
  let slPx = NaN;
  let tpPx = NaN;
  let peak = NaN;
  let trough = NaN;
  let lastLongExit: number | null = null;
  let lastShortExit: number | null = null;
  let lastEntry: { side: ScoreSide; bar: number } | null = null;

  for (let i = 1; i < n; i++) {
    if (!Number.isFinite(score[i])) continue;

    if (pos === 1) peak = Math.max(peak, score[i]);
    if (pos === -1) trough = Math.min(trough, score[i]);

    if (pos === 1) {
      const hitSL = lows[i] <= slPx;
      const hitTP = highs[i] >= tpPx;
      const sigExit =
        crossUnder(i, score, 0) || (peak > CS_STRONG && crossUnder(i, score, sigLine));
      if (hitSL || hitTP || sigExit) {
        pos = 0;
        lastLongExit = i;
      }
    }
    if (pos === -1) {
      const hitSL = highs[i] >= slPx;
      const hitTP = lows[i] <= tpPx;
      const sigExit =
        crossOver(i, score, 0) || (trough < -CS_STRONG && crossOver(i, score, sigLine));
      if (hitSL || hitTP || sigExit) {
        pos = 0;
        lastShortExit = i;
      }
    }

    const longSetup =
      crossOver(i, score, CS_ENTRY) &&
      score[i] > sigLine[i] &&
      volOk[i] &&
      closes[i] > emaLine[i] &&
      stochK[i] < CS_K_MAX_LONG &&
      paneKst[i] > paneKstSig[i];
    const shortSetup =
      crossUnder(i, score, neg) &&
      score[i] < sigLine[i] &&
      volOk[i] &&
      closes[i] < emaLine[i] &&
      stochK[i] > CS_K_MIN_SHORT &&
      paneKst[i] < paneKstSig[i];

    const longCoolOk = lastLongExit === null || i - lastLongExit >= CS_COOLDOWN;
    const shortCoolOk = lastShortExit === null || i - lastShortExit >= CS_COOLDOWN;

    if (longSetup && longCoolOk && pos <= 0) {
      if (pos === -1) lastShortExit = i;
      pos = 1;
      slPx = closes[i] - CS_SL_MULT * atr[i];
      tpPx = closes[i] + CS_TP_MULT * atr[i];
      peak = score[i];
      lastEntry = { side: "LONG", bar: i };
    } else if (shortSetup && shortCoolOk && pos >= 0) {
      if (pos === 1) lastLongExit = i;
      pos = -1;
      slPx = closes[i] + CS_SL_MULT * atr[i];
      tpPx = closes[i] - CS_TP_MULT * atr[i];
      trough = score[i];
      lastEntry = { side: "SHORT", bar: i };
    }
  }

  const signal: ScoreSignal | null =
    lastEntry && last - lastEntry.bar < withinBars
      ? {
          side: lastEntry.side,
          barsAgo: last - lastEntry.bar,
          open: pos === (lastEntry.side === "LONG" ? 1 : -1),
        }
      : null;

  return {
    score: score[last],
    signalLine: sigLine[last],
    rvol: rvol[last],
    position: pos,
    signal,
  };
}
