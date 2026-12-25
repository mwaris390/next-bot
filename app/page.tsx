import { unstable_rethrow } from "next/navigation";
import AutoRefresh from "./_components/auto-refresh";
import BtcMeter from "./_components/btc-meter";
import MarketBias, { type MarketStats } from "./_components/market-bias";
import {
  CANDLE_CACHE_GRACE_MS,
  RateLimitedError,
  getFilteredPairs,
  getKlines,
  isNearWeightCap,
  isPastWeightSoftCap,
  isThrottled,
  klinesNeedNetwork,
  sleep,
  weightCooldownMs,
} from "./_lib/binance";
import { type BtcMomentum, getBtcMomentum } from "./_lib/btc-momentum";
import {
  ATR_LENGTH,
  CANDLE_MS,
  CRITERIA,
  type Criterion,
  EMA_FAST,
  EMA_SLOW,
  INTERVAL,
  INTERVAL_LABEL,
  KST_CROSS_BARS,
  KST_ROC,
  KST_SIGNAL,
  KST_SMA,
  NEAR_PCT,
  SIGNAL_BARS,
  STOCH_D,
  STOCH_K,
  STOCH_LENGTH,
  STOCH_MID,
  STOCH_RSI_LENGTH,
  type Reading,
  type Side,
  type HourlyContext,
  evaluate,
  hourlyContext,
} from "./_lib/watchlist";
import { CS_ENTRY, CS_MIN_RVOL } from "./_lib/composite-score";
import {
  CEB_ACCEPT,
  CEB_RECENT_BARS,
  COMP_MIN_BARS,
} from "./_lib/hourly-context";
import {
  MACD_CANDLE_MS,
  MACD_CROSS_BARS,
  MACD_FAST,
  MACD_INTERVAL,
  MACD_INTERVAL_LABEL,
  MACD_KLINE_LIMIT,
  MACD_SIGNAL,
  MACD_SLOW,
  type MacdCross,
  macdCross,
} from "./_lib/macd-cross";
import {
  type Tradability,
  VOL_GOOD_LO,
  VOL_WILD,
  formatVolume,
  median,
  tradability,
} from "./_lib/tradability";

// Binance buckets klines request-weight by `limit` ([100,500) costs 2,
// [500,1000) costs 5). The 1h series needs the top of the 5 bucket: CEB-X's
// regime test reads VR(16, 512) on the bar before a break, plus a replay
// window — ~570 closed bars at least. 999 is the most that bucket buys.
const KLINE_LIMIT = 999;

// One clock: everything reads the last CLOSED candle (see ./_lib/watchlist),
// so nothing changes until the next close. Klines are held until then and the
// page re-scans once per candle.
function ttlUntilClose(periodMs: number): number {
  return periodMs - (Date.now() % periodMs) + CANDLE_CACHE_GRACE_MS;
}
const candleTtlMs = () => ttlUntilClose(CANDLE_MS);
const macdTtlMs = () => ttlUntilClose(MACD_CANDLE_MS);
// The BTC card keeps its own 1h clock (see ./_lib/btc-momentum).
const BTC_CANDLE_MS = 60 * 60_000;

const MAX_CONCURRENT = 20;
const BATCH_DELAY_MS = 120;

const DISPLAY_LIMIT = 50;

// ─────────────── Trend filter: liquid AND moving ───────────────
// Quiet coins tick the boxes too — RSI sits at 50 and price hugs the EMAs
// precisely because nothing is happening. These cut them before either table.
/** 24h quote volume floor, on closed candles. */
const SCAN_MIN_VOLUME = 20_000_000;
/** ATR% must be at least this multiple of the scan median… */
const MIN_VOL_RATIO = VOL_GOOD_LO;
/** …and at most this (past it the bars are noise, not trend). */
const MAX_VOL_RATIO = VOL_WILD;

// ==================== Scan ====================

type Row = Reading & {
  symbol: string;
  /** Each condition, for this row's `side`. */
  criteria: Record<Criterion, boolean>;
  tradability: Tradability;
  /** Fresh 4H MACD cross; only set on the MACD table's rows. */
  macd: MacdCross | null;
} & HourlyContext;

interface ScanResult {
  full: Row[];
  crossed: Row[];
  fullTotal: number;
  crossedTotal: number;
  filteredOut: number;
  market: MarketStats;
  medianAtrPercent: number;
  scanned: number;
  rateLimited: boolean;
  scannedAt: number;
}

/**
 * Fetches klines for every symbol in rate-limited batches and maps each series
 * through `read`.
 */
async function fetchEach<T>(
  symbols: string[],
  interval: string,
  limit: number,
  ttlMs: () => number,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  read: (klines: any[]) => T | null,
): Promise<{ results: Map<string, T>; rateLimited: boolean }> {
  const results = new Map<string, T>();
  let rateLimited = false;

  for (let i = 0; i < symbols.length; i += MAX_CONCURRENT) {
    const chunk = symbols.slice(i, i + MAX_CONCURRENT);

    const willHitNetwork = chunk.some((symbol) =>
      klinesNeedNetwork(symbol, interval, limit),
    );

    if (willHitNetwork && isThrottled()) {
      rateLimited = true;
    } else if (willHitNetwork && isNearWeightCap()) {
      rateLimited = true;
      break;
    } else if (willHitNetwork && isPastWeightSoftCap()) {
      await sleep(weightCooldownMs);
    }

    await Promise.all(
      chunk.map(async (symbol) => {
        try {
          const klines = await getKlines(symbol, interval, limit, ttlMs());
          const value = read(klines);
          if (value) results.set(symbol, value);
        } catch (error) {
          if (error instanceof RateLimitedError) rateLimited = true;
          else console.log("scan error", symbol, interval, error);
        }
      }),
    );

    if (willHitNetwork && i + MAX_CONCURRENT < symbols.length) {
      await sleep(BATCH_DELAY_MS);
    }
  }

  return { results, rateLimited };
}

/** Badges left blank when the 1h series couldn't be re-read. */
const NO_CONTEXT: HourlyContext = {
  compression: { compressed: false, bars: 0, loaded: false, adx: NaN, bbwRank: NaN },
  ceb: { signal: null, fakeout: null },
};

async function scan(): Promise<ScanResult> {
  const pairs = await getFilteredPairs();
  const hourly = await fetchEach(
    pairs.map((p) => p.symbol),
    INTERVAL,
    KLINE_LIMIT,
    candleTtlMs,
    evaluate,
  );
  let rateLimited = hourly.rateLimited;
  const readings = [...hourly.results].map(([symbol, reading]) => ({
    symbol,
    reading,
  }));

  // Market read: the whole universe, before any filter.
  const market: MarketStats = {
    total: readings.length,
    aboveEma50: 0,
    emaBullStack: 0,
    kstAbove: 0,
    kstUp: 0,
    kstDown: 0,
  };
  for (const { reading: r } of readings) {
    if (r.kstAbove) market.kstAbove += 1;
    if (r.closedPrice > r.ema50) market.aboveEma50 += 1;
    if (r.ema50 > r.ema200) market.emaBullStack += 1;
    if (r.kstBarsAgo != null && r.kstBarsAgo < KST_CROSS_BARS) {
      if (r.kstCrossSide === "LONG") market.kstUp += 1;
      else if (r.kstCrossSide === "SHORT") market.kstDown += 1;
    }
  }

  // Volatility is judged against the whole scan's median.
  const medianAtrPercent = median(readings.map(({ reading }) => reading.atrPercent));

  type Base = Omit<Row, keyof HourlyContext>;
  const rows: Base[] = [];
  let filteredOut = 0;
  for (const { symbol, reading } of readings) {
    const t = tradability(reading.atrPercent, reading.volume24h, medianAtrPercent);
    if (
      reading.volume24h < SCAN_MIN_VOLUME ||
      t.volatilityRatio < MIN_VOL_RATIO ||
      t.volatilityRatio > MAX_VOL_RATIO
    ) {
      filteredOut += 1;
      continue;
    }
    rows.push({
      ...reading,
      symbol,
      criteria: reading.criteriaFor[reading.side],
      tradability: t,
      macd: null,
    });
  }

  const byTradability = (a: Base, b: Base) => b.tradability.score - a.tradability.score;
  // Signals = a Composite Score BUY / SELL on one of the last SIGNAL_BARS
  // closes — the only triangle the indicator draws.
  const full = rows.filter((r) => r.composite.signal).sort(byTradability);
  // Crossed = MACD through its signal line on one of the last MACD_CROSS_BARS
  // closed 4h candles. The row takes the cross's side; newest cross first.
  const macd = await fetchEach(
    rows.map((r) => r.symbol),
    MACD_INTERVAL,
    MACD_KLINE_LIMIT,
    macdTtlMs,
    macdCross,
  );
  rateLimited ||= macd.rateLimited;
  const crossed = rows
    .flatMap((r) => {
      const cross = macd.results.get(r.symbol);
      if (!cross) return [];
      const { side } = cross;
      return [{ ...r, side, criteria: r.criteriaFor[side], macd: cross }];
    })
    .sort((a, b) => a.macd.barsAgo - b.macd.barsAgo || byTradability(a, b));

  // 1h compression + CEB-X badges, only for the rows that get shown, off the
  // 1h series already in cache.
  const withContext = async (shown: Base[]): Promise<Row[]> => {
    const out: Row[] = [];
    for (const r of shown) {
      let context: HourlyContext = NO_CONTEXT;
      try {
        context = hourlyContext(
          await getKlines(r.symbol, INTERVAL, KLINE_LIMIT, candleTtlMs()),
        );
      } catch (error) {
        if (error instanceof RateLimitedError) rateLimited = true;
      }
      out.push({ ...r, ...context });
    }
    return out;
  };
  const [fullShown, crossedShown] = await Promise.all([
    withContext(full.slice(0, DISPLAY_LIMIT)),
    withContext(crossed.slice(0, DISPLAY_LIMIT)),
  ]);

  return {
    full: fullShown,
    crossed: crossedShown,
    fullTotal: full.length,
    crossedTotal: crossed.length,
    filteredOut,
    market,
    medianAtrPercent,
    scanned: pairs.length,
    rateLimited,
    scannedAt: Date.now(),
  };
}

// ==================== Presentation helpers ====================

const TH = ({ children }: { children: React.ReactNode }) => (
  <th className="text-left py-4 whitespace-nowrap">{children}</th>
);

function SidePill({ side }: { side: Side }) {
  return (
    <span
      className={`px-3 py-1 rounded-full text-xs font-bold whitespace-nowrap ${
        side === "LONG"
          ? "bg-green-500/20 text-green-400"
          : "bg-red-500/20 text-red-400"
      }`}
    >
      {side === "LONG" ? "LONG ↑" : "SHORT ↓"}
    </span>
  );
}

// ─────────────── Badges ───────────────
// Every class name is spelled out in full: Tailwind only generates CSS for
// literal strings it finds in the source.
const TONE = {
  bull: "bg-emerald-500/15 text-emerald-300",
  bear: "bg-rose-500/15 text-rose-300",
  warn: "bg-amber-500/15 text-amber-300",
  calm: "bg-cyan-500/15 text-cyan-300",
  muted: "bg-gray-800 text-gray-400",
} as const;
type Tone = keyof typeof TONE;

function Badge({
  tone,
  met = false,
  children,
}: {
  tone: Tone;
  /** Outlined when this badge is the reason a criterion passed. */
  met?: boolean;
  children: React.ReactNode;
}) {
  return (
    <span
      className={`w-fit whitespace-nowrap rounded-full px-2.5 py-0.5 text-xs font-semibold ${TONE[tone]} ${
        met ? "ring-1 ring-current" : ""
      }`}
    >
      {children}
    </span>
  );
}

/** A badge, plus a line of plain detail under it. */
function Cell({
  title,
  children,
  detail,
}: {
  title: string;
  children: React.ReactNode;
  detail?: React.ReactNode;
}) {
  return (
    <span className="inline-flex flex-col gap-1" title={title}>
      {children}
      {detail && (
        <span className="whitespace-nowrap text-[11px] text-gray-500">{detail}</span>
      )}
    </span>
  );
}

function Change({ value }: { value: number }) {
  return (
    <span
      className={`font-medium ${value >= 0 ? "text-green-400" : "text-red-400"}`}
    >
      {value >= 0 ? "+" : ""}
      {value.toFixed(2)}%
    </span>
  );
}

const candlesAgo = (barsAgo: number) =>
  barsAgo === 0 ? "on the last candle" : `${barsAgo + 1} candles ago`;

const sideTone = (bullish: boolean): Tone => (bullish ? "bull" : "bear");

/** PART B: score now, vs its signal line, and a fresh BUY / SELL if any. */
function ScoreCell({ r }: { r: Row }) {
  const c = r.composite;
  const s = c.signal;
  const tone: Tone =
    c.score >= CS_ENTRY ? "bull" : c.score <= -CS_ENTRY ? "bear" : "muted";
  return (
    <Cell
      title={`Composite score ${c.score.toFixed(1)} (signal line ${c.signalLine.toFixed(1)}) • RVOL ${c.rvol.toFixed(2)} (entry needs ≥ ${CS_MIN_RVOL}) • BUY/SELL = cross of ±${CS_ENTRY} from the Pine state machine`}
      detail={`${c.score >= c.signalLine ? "above" : "below"} line ${c.signalLine.toFixed(0)} · RVOL ${c.rvol.toFixed(2)}`}
    >
      <Badge tone={tone}>Score {c.score >= 0 ? "+" : ""}{c.score.toFixed(0)}</Badge>
      {s && (
        <Badge tone={sideTone(s.side === "LONG")} met>
          {s.side === "LONG" ? "▲ BUY" : "▼ SELL"} · {candlesAgo(s.barsAgo)}
          {s.open ? "" : " (exited)"}
        </Badge>
      )}
    </Cell>
  );
}

function EmaCell({ r }: { r: Row }) {
  const bull = r.ema50 >= r.ema200;
  return (
    <Cell
      title={`EMA ${EMA_FAST} ${r.ema50.toPrecision(6)} vs EMA ${EMA_SLOW} ${r.ema200.toPrecision(6)}`}
      detail={`EMA ${EMA_FAST} ${bull ? ">" : "<"} EMA ${EMA_SLOW}`}
    >
      <Badge tone={sideTone(bull)} met={r.criteria.ema}>
        {bull ? "↑ Bullish stack" : "↓ Bearish stack"}
      </Badge>
    </Cell>
  );
}

function KstCell({ r }: { r: Row }) {
  return (
    <Cell
      title={`KST ${r.kst.toFixed(3)} vs signal ${r.kstSignal.toFixed(3)}`}
      detail={`${r.kst.toFixed(2)} vs ${r.kstSignal.toFixed(2)}`}
    >
      <Badge tone={sideTone(r.kstAbove)} met={r.criteria.kst}>
        {r.kstAbove ? "↑ Above signal" : "↓ Below signal"}
      </Badge>
    </Cell>
  );
}

function StochCell({ r }: { r: Row }) {
  const rising = r.stochK > r.stochD;
  const below = r.stochK < STOCH_MID;
  return (
    <Cell
      title={`Stoch RSI(${STOCH_K}, ${STOCH_D}, ${STOCH_RSI_LENGTH}, ${STOCH_LENGTH}) — long: %K > %D, short: %K < %D, long %K < ${STOCH_MID}, short %K > ${STOCH_MID}`}
      detail={`K ${r.stochK.toFixed(1)} · D ${r.stochD.toFixed(1)}`}
    >
      <Badge tone={r.criteria.stoch ? sideTone(rising) : "muted"} met={r.criteria.stoch}>
        K {rising ? ">" : "<"} D, {below ? "<" : ">"} {STOCH_MID}
      </Badge>
    </Cell>
  );
}

function NearCell({ r }: { r: Row }) {
  const t = r.touches[0];
  const above = t.distancePct >= 0;
  return (
    <Cell
      title={`Near = close within ${NEAR_PCT}% of EMA ${EMA_FAST} or ${EMA_SLOW}, above it for a long and below it for a short`}
      detail={`${Math.abs(t.distancePct).toFixed(2)}% ${above ? "above" : "below"} EMA ${t.length}`}
    >
      <Badge tone={r.criteria.near ? "calm" : "muted"} met={r.criteria.near}>
        {r.criteria.near ? `On EMA ${t.length}` : `Away from EMA ${t.length}`}
      </Badge>
    </Cell>
  );
}

function MacdCell({ cross }: { cross: MacdCross }) {
  const up = cross.side === "LONG";
  return (
    <Cell
      title={`${MACD_INTERVAL_LABEL} MACD(${MACD_FAST}, ${MACD_SLOW}, ${MACD_SIGNAL}) ${cross.macd.toPrecision(4)} vs signal ${cross.signal.toPrecision(4)}`}
      detail={
        cross.barsAgo === 0
          ? `last closed ${MACD_INTERVAL_LABEL} candle`
          : `${cross.barsAgo + 1} ${MACD_INTERVAL_LABEL} candles ago`
      }
    >
      <Badge tone={sideTone(up)} met>
        {up ? "↑ Crossed above" : "↓ Crossed below"}
      </Badge>
    </Cell>
  );
}

const CRITERION_CELL: Record<Criterion, (props: { r: Row }) => React.ReactNode> = {
  ema: EmaCell,
  kst: KstCell,
  stoch: StochCell,
  near: NearCell,
};

const ago = (barsAgo: number) => (barsAgo === 0 ? "last 1H candle" : `${barsAgo + 1}h ago`);

/** 1H compression and CEB-X — context only, never a gate. */
function ContextCell({ r }: { r: Row }) {
  const { compression: comp, ceb } = r;
  const signal =
    ceb.signal && ceb.signal.barsAgo < CEB_RECENT_BARS ? ceb.signal : null;
  const fake =
    ceb.fakeout && ceb.fakeout.barsAgo < CEB_RECENT_BARS ? ceb.fakeout : null;
  if (!comp.compressed && !signal && !fake) {
    return <span className="text-xs text-gray-600">—</span>;
  }
  return (
    <span className="inline-flex flex-col gap-1.5">
      {comp.compressed && (
        <Cell
          title={`1H compression: ADX ${comp.adx.toFixed(1)}, BB width rank ${comp.bbwRank.toFixed(0)}%, RSI in band • loaded after ${COMP_MIN_BARS} bars`}
          detail={`${comp.bars} bar${comp.bars === 1 ? "" : "s"} compressed`}
        >
          <Badge tone="warn">{comp.loaded ? "Loaded coil" : "Compressing"}</Badge>
        </Cell>
      )}
      {signal && (
        <Cell
          title={`1H CEB-X ${signal.side === 1 ? "LONG" : "SHORT"} breakout, accepted after ${CEB_ACCEPT} closes • regime: ${signal.why} • box ${signal.boxBot.toPrecision(6)} – ${signal.boxTop.toPrecision(6)}`}
          detail={ago(signal.barsAgo)}
        >
          <Badge tone={sideTone(signal.side === 1)}>
            CEB-X {signal.side === 1 ? "LONG ↑" : "SHORT ↓"}
          </Badge>
        </Cell>
      )}
      {fake && (
        <Cell
          title="1H CEB-X fakeout: closed back inside the box before acceptance"
          detail={ago(fake.barsAgo)}
        >
          <Badge tone="muted">CEB-X × {fake.side === 1 ? "up" : "down"} fakeout</Badge>
        </Cell>
      )}
    </span>
  );
}

const HEADER: Record<Criterion, string> = {
  ema: "EMA 50/200",
  kst: "KST",
  stoch: "Stoch RSI",
  near: "Price vs EMA",
};

function SetupTable({
  title,
  badgeClass,
  rows,
  total,
  subtitle,
  empty,
  showMacd = false,
}: {
  title: string;
  badgeClass: string;
  rows: Row[];
  total: number;
  subtitle: string;
  empty: string;
  /** Adds the 4H MACD cross column. */
  showMacd?: boolean;
}) {
  const longs = rows.filter((r) => r.side === "LONG").length;
  const columns = 8 + CRITERIA.length + (showMacd ? 1 : 0);
  return (
    <div className="bg-gray-900 rounded-3xl shadow-2xl p-8">
      <div className="mb-6 flex flex-wrap items-baseline gap-x-4 gap-y-2">
        <h2 className="text-3xl font-semibold text-white">{title}</h2>
        <span className={`rounded-full px-3 py-1 text-sm font-semibold ${badgeClass}`}>
          {total}
        </span>
        <span className="text-sm text-green-400">{longs} long</span>
        <span className="text-sm text-red-400">{rows.length - longs} short</span>
        <p className="text-sm text-gray-500">
          {subtitle}
          {total > rows.length ? ` — ${rows.length} of ${total} shown` : ""}
        </p>
      </div>
      <div className="overflow-x-auto">
        <table className="w-full text-sm">
          <thead className="text-gray-400 border-b border-gray-700">
            <tr>
              <TH>#</TH>
              <TH>Pair</TH>
              <TH>Side</TH>
              {showMacd && <TH>{MACD_INTERVAL_LABEL} MACD</TH>}
              <TH>Score</TH>
              {CRITERIA.map((c) => (
                <TH key={c}>{HEADER[c]}</TH>
              ))}
              <TH>1H context</TH>
              <TH>ATR%</TH>
              <TH>24h volume</TH>
              <TH>24h %</TH>
            </tr>
          </thead>
          <tbody>
            {rows.map((r, i) => (
              <tr
                key={r.symbol}
                className="border-b border-gray-800 hover:bg-gray-800/70 transition-colors"
              >
                <td className="py-4">{i + 1}</td>
                <td className="py-4 font-semibold">{r.symbol}</td>
                <td className="py-4">
                  <SidePill side={r.side} />
                </td>
                {showMacd && (
                  <td className="py-4">{r.macd && <MacdCell cross={r.macd} />}</td>
                )}
                <td className="py-4">
                  <ScoreCell r={r} />
                </td>
                {CRITERIA.map((c) => (
                  <td key={c} className="py-4">
                    {CRITERION_CELL[c]({ r })}
                  </td>
                ))}
                <td className="py-4">
                  <ContextCell r={r} />
                </td>
                <td
                  className="py-4 font-mono text-xs text-gray-300"
                  title={`ATR(${ATR_LENGTH}) is ${r.tradability.volatilityRatio.toFixed(2)}× the scan median`}
                >
                  {r.atrPercent.toFixed(2)}%
                </td>
                <td className="py-4 font-mono text-xs text-gray-300">
                  {formatVolume(r.volume24h)}
                </td>
                <td className="py-4">
                  <Change value={r.change24h} />
                </td>
              </tr>
            ))}
            {rows.length === 0 && (
              <tr>
                <td colSpan={columns} className="py-12 text-center text-gray-500">
                  {empty}
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}

// ==================== Page ====================

export default async function TrendPullbackScanner() {
  let result: ScanResult;
  let btc: BtcMomentum | null = null;

  try {
    [result, btc] = await Promise.all([
      scan(),
      getBtcMomentum(ttlUntilClose(BTC_CANDLE_MS)),
    ]);
  } catch (error) {
    // Next signals "this route must render dynamically" by throwing — that's
    // control flow, not a scanner failure, so it has to pass straight through.
    unstable_rethrow(error);
    console.log("scanner error", error);
    return (
      <div className="min-h-screen bg-gray-950 text-red-400 flex items-center justify-center p-10">
        <div className="text-center">
          <h2 className="text-2xl mb-4">Failed to load scanner</h2>
          <p>Please refresh the page.</p>
        </div>
      </div>
    );
  }

  const { market } = result;
  const breadth =
    market.total > 0
      ? {
          bull: market.aboveEma50,
          total: market.total,
          percent: (market.aboveEma50 / market.total) * 100,
        }
      : null;

  return (
    <div className="min-h-screen bg-gray-950 text-gray-100 p-8">
      <div className="max-w-7xl mx-auto space-y-10">
        <div className="grid items-start gap-6 lg:grid-cols-[16rem_1fr_16rem]">
          <div className="flex justify-center lg:justify-start">
            <MarketBias stats={market} btc={btc} />
          </div>

          <div className="text-center">
            <h1 className="text-5xl font-bold tracking-tight mb-3">
              Binance Futures {INTERVAL_LABEL} Trend Pullback Scanner
            </h1>
            <p className="text-gray-400">
              Composite Score BUY/SELL with KST agreeing • EKS context: EMA{" "}
              {EMA_FAST}/{EMA_SLOW} trend, KST, Stoch RSI, price on an EMA •
              liquid and moving coins only
            </p>
            <p className="mt-2 text-sm text-gray-500">
              Every reading is on the last closed {INTERVAL_LABEL} candle (MACD:{" "}
              {MACD_INTERVAL_LABEL}) • re-scanned at each {INTERVAL_LABEL} close
            </p>
            <AutoRefresh
              candleMs={CANDLE_MS}
              graceMs={CANDLE_CACHE_GRACE_MS}
              scannedAt={result.scannedAt}
            />
            {result.rateLimited && (
              <p className="mt-4 inline-block rounded-full bg-amber-500/15 px-4 py-2 text-sm text-amber-400">
                ⚠️ Binance rate limit reached — some pairs were served from
                cache or skipped. Refresh in a minute for a full scan.
              </p>
            )}
          </div>

          <div className="flex justify-center lg:justify-end">
            <BtcMeter momentum={btc} breadth={breadth} />
          </div>
        </div>

        <SetupTable
          title="🎯 Signals"
          badgeClass="bg-emerald-500/20 text-emerald-300"
          rows={result.full}
          total={result.fullTotal}
          subtitle={`Score BUY/SELL within the last ${SIGNAL_BARS} closed candles • most tradable first`}
          empty={`No signal in the last ${SIGNAL_BARS} closed candles`}
        />

        <SetupTable
          title={`⚡ Fresh ${MACD_INTERVAL_LABEL} MACD cross`}
          badgeClass="bg-amber-500/20 text-amber-300"
          rows={result.crossed}
          total={result.crossedTotal}
          subtitle={`MACD crossed its signal line within the last ${MACD_CROSS_BARS} closed ${MACD_INTERVAL_LABEL} candles • newest cross first, then most tradable`}
          empty={`No MACD cross in the last ${MACD_CROSS_BARS} closed ${MACD_INTERVAL_LABEL} candles`}
          showMacd
        />

        <p className="text-center text-xs text-gray-500">
          Long: EMA {EMA_FAST} &gt; EMA {EMA_SLOW}, KST({KST_ROC.join(" ")} /{" "}
          {KST_SMA.join(" ")} / {KST_SIGNAL}) above its signal, Stoch RSI %K
          &gt; %D and %K &lt; {STOCH_MID} (short: %K &lt; %D, %K &gt; {STOCH_MID}), close 0–{NEAR_PCT}% above EMA{" "}
          {EMA_FAST} or {EMA_SLOW}; short is the mirror •
          Score = 100 × (0.4 trend + 0.4 KST momentum + 0.2 Stoch RSI) ×
          RVOL factor; BUY = cross above +{CS_ENTRY} with score over its
          line, RVOL ≥ {CS_MIN_RVOL}, close above EMA 50, %K &lt; 80, KST
          above its signal (SELL mirrored), shown for {SIGNAL_BARS}
          candles, through the Pine position state machine •{" "}
          {MACD_INTERVAL_LABEL} MACD({MACD_FAST}, {MACD_SLOW}, {MACD_SIGNAL}):
          line crossing above its signal = long, below = short • 1H
          context: compression (ADX &lt; 20, BB width in bottom 20%, RSI
          40–60; loaded after {COMP_MIN_BARS} bars) and CEB-X breakouts /
          fakeouts from the last {CEB_RECENT_BARS} closed hours •
          Filter: 24h volume ≥ ${(SCAN_MIN_VOLUME / 1_000_000).toFixed(0)}M and
          ATR% {MIN_VOL_RATIO}×–{MAX_VOL_RATIO}× the scan median (
          {result.medianAtrPercent.toFixed(2)}%) — {result.filteredOut} of{" "}
          {market.total} pairs cut as too thin, too quiet or too wild • Scanned{" "}
          {result.scanned} perpetuals • No SL/TP shown by design — read the
          levels off the chart
        </p>
      </div>
    </div>
  );
}
