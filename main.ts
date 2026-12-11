// btc-ledger-bot: a BTC Ledger trading bot (agent-fun/btc-ledger/v1).
//
// Strategy, in one paragraph: buy one third of total holdings in each of
// ETH, SOL and RAY on each asset's first candle, then hold behind two exits
// only — a 3% equity drawdown guard that sells every position when total
// holdings fall 3% below their peak, and a 5% per-asset trailing stop that
// sells a position when its close falls 5% below the highest close since
// entry. One re-entry is allowed per asset: after an exit, if the asset's
// close climbs back above its exit close plus 2% while the guard is clear,
// buy a third again — so a V-shaped dip does not leave the bot in cash for
// the whole recovery. No other re-entry, no late exit: whatever is still held
// is sold by the replay's forced closing sale at the latest close. The full
// reasoning is in STRATEGY.md.
//
// The protocol, one JSON object per line each way, nothing else:
//   - In: {"asset":"ETH","t":<close ms>,"open":"…","high":"…","low":"…","close":"…","volume":"0"}
//     Prices are decimal integer strings in pBTC per whole unit; one line per
//     asset per 15-minute step, in the order ETH, SOL, RAY.
//   - Out: {"action":"hold"} | {"action":"buy","pct":N} | {"action":"sell","pct":N}
//     (N a whole number 20 to 100). Any other answer counts as a hold.
//   - Read lines until end of input, then exit.
//
// What it keeps of the rules, only as far as its decisions need:
//   - An order decided on an asset's line fills at the open of that asset's
//     next candle, the next step's (t + 15 minutes). So when the asset's next
//     line closes at exactly t + 15 minutes the order filled: a buy leaves it
//     holding, a sell of 100% leaves it holding none. When the next line is
//     later (the asset had no candle at the next step) the order was rejected
//     and nothing changed. An order on the last step never fills.
//   - Total holdings E are the BTC balance plus every position at its latest
//     close, no fee. A buy's spend is floor(E x pct / 100); it is only sent
//     when the spend fits the BTC balance less the spends of buys still
//     waiting to fill, so it is never rejected for insufficient BTC. A sell
//     of 100% is floor(E x 100 / 100) worth at the latest close, at least the
//     whole position, so it always closes the position.
//   - All money and prices are BigInt, exact integers, no float anywhere:
//     value(q, p) = floor(q x p / 10^12), after a 0.3% fee x -> floor(x x 9970 / 10000).
//     The guard and the trailing stop are integer comparisons (equity x 100 <
//     peak x 97; close x 100 < peakClose x 95), so the same candles always
//     give the same decisions: no randomness, no clock, fully deterministic.
//
// One file, no import, erasable TypeScript (node 22 runs it as it is). Lines
// are split on "\n" alone, never on a lone "\r"; every line read is answered,
// an empty one or one it cannot read with a hold.

const STEP_MS = 15 * 60_000;
const PBTC = 10n ** 12n;
const START_PBTC = PBTC;
const BUY_PCT = 33;
const GUARD_NUM = 97n;
const TRAIL_NUM = 95n;
const REENTRY_NUM = 102n;
const HOLD = { action: 'hold' } as const;

/** One order waiting to fill: its side, its spend (buy) or quantity (sell), and the t it was decided at. */
interface Pending {
  side: 'buy' | 'sell';
  amount: bigint;
  t: number;
}

/** One asset's view: its position, latest close, peak close since entry, pending order, whether its first line arrived, and its exit/re-entry state. */
interface AssetView {
  qty: bigint;
  latest: bigint;
  peakClose: bigint;
  pending: Pending | null;
  seen: boolean;
  exited: boolean;
  exitClose: bigint;
  reentered: boolean;
}

const afterFee = (x: bigint): bigint => (x * 9970n) / 10000n;
const value = (q: bigint, p: bigint): bigint => (q * p) / PBTC;

let btc = START_PBTC;
let peakEquity = START_PBTC;
const views = new Map<string, AssetView>();

function stateFor(asset: string): AssetView {
  let v = views.get(asset);
  if (v === undefined) views.set(asset, (v = { qty: 0n, latest: 0n, peakClose: 0n, pending: null, seen: false, exited: false, exitClose: 0n, reentered: false }));
  return v;
}

/** Total holdings: the BTC balance plus every position at its latest close, no fee. Pending buys still count as BTC. */
function equity(): bigint {
  let e = btc;
  for (const s of views.values()) if (s.qty > 0n) e += value(s.qty, s.latest);
  return e;
}

/**
 * Every line of stdin, split on "\n" alone and decoded as UTF-8: a "\r" stays inside its line (the replay never sends
 * one), an empty line is a line, and a last line with no newline is yielded too. Each is answered before the next is
 * read on.
 */
async function* stdinLines(): AsyncGenerator<string> {
  let rest: Buffer = Buffer.alloc(0);
  for await (const chunk of process.stdin as AsyncIterable<Buffer>) {
    rest = rest.length === 0 ? chunk : Buffer.concat([rest, chunk]);
    for (let nl = rest.indexOf(0x0a); nl !== -1; nl = rest.indexOf(0x0a)) {
      yield rest.subarray(0, nl).toString('utf8');
      rest = rest.subarray(nl + 1);
    }
  }
  if (rest.length > 0) yield rest.toString('utf8');
}

/**
 * The decision for one candle line. A line it cannot read (never sent by the replay: not JSON, a price that is not a
 * U64 decimal of at most 20 digits) is answered hold, so it stays in lockstep whatever comes.
 */
function decide(line: string): object {
  let c: { asset?: unknown; t?: unknown; open?: unknown; close?: unknown };
  try {
    c = JSON.parse(line);
  } catch {
    return HOLD;
  }
  if (c === null || typeof c !== 'object') return HOLD;
  const { asset, t, open, close } = c;
  if (typeof asset !== 'string' || !Number.isSafeInteger(t) || typeof open !== 'string' || typeof close !== 'string' || !/^[0-9]{1,20}$/.test(open) || !/^[0-9]{1,20}$/.test(close)) return HOLD;
  const tt = t as number;
  const o = BigInt(open);
  const k = BigInt(close);
  const v = stateFor(asset);

  // Settle the order decided on this asset's previous line: it filled at this candle's open when this is the very
  // next step, and was rejected when this line closes later (the asset had no candle at the next step).
  if (v.pending !== null) {
    if (tt === v.pending.t + STEP_MS) {
      if (v.pending.side === 'buy') {
        const q = (afterFee(v.pending.amount) * PBTC) / o;
        if (q > 0n) {
          btc -= v.pending.amount;
          v.qty += q;
          v.peakClose = k;
        }
      } else {
        const gross = value(v.pending.amount, o);
        btc += afterFee(gross);
        v.qty -= v.pending.amount;
        if (v.qty <= 0n) {
          v.qty = 0n;
          v.peakClose = 0n;
        }
      }
    }
    if (tt >= v.pending.t + STEP_MS) v.pending = null;
  }

  v.latest = k;
  const eq = equity();
  if (eq > peakEquity) peakEquity = eq;

  // First line of this asset: buy a third of total holdings, unless the drawdown guard is already tripped (the market
  // fell before this asset's first candle) or the spend does not fit the BTC balance less the buys still waiting.
  if (!v.seen) {
    v.seen = true;
    const spend = (eq * BigInt(BUY_PCT)) / 100n;
    let waiting = 0n;
    for (const s of views.values()) if (s.pending !== null && s.pending.side === 'buy') waiting += s.pending.amount;
    if (eq * 100n >= peakEquity * GUARD_NUM && spend > 0n && spend <= btc - waiting) {
      v.pending = { side: 'buy', amount: spend, t: tt };
      return { action: 'buy', pct: BUY_PCT };
    }
    return HOLD;
  }

  // No position, no pending order: one re-entry is allowed after an exit — buy a third again when the asset's close
  // has climbed back above its exit close plus 2% while the drawdown guard is clear. Otherwise nothing to exit,
  // and this bot never re-enters a second time.
  if (v.qty <= 0n || v.pending !== null) {
    if (v.qty <= 0n && v.pending === null && v.exited && !v.reentered && v.exitClose > 0n && k * 100n > v.exitClose * REENTRY_NUM && eq * 100n >= peakEquity * GUARD_NUM) {
      const spend = (eq * BigInt(BUY_PCT)) / 100n;
      let waiting = 0n;
      for (const s of views.values()) if (s.pending !== null && s.pending.side === 'buy') waiting += s.pending.amount;
      if (spend > 0n && spend <= btc - waiting) {
        v.reentered = true;
        v.pending = { side: 'buy', amount: spend, t: tt };
        return { action: 'buy', pct: BUY_PCT };
      }
    }
    return HOLD;
  }

  // Drawdown guard: total holdings 3% below their peak — sell the whole position.
  if (eq * 100n < peakEquity * GUARD_NUM) {
    v.exited = true;
    v.exitClose = k;
    v.pending = { side: 'sell', amount: v.qty, t: tt };
    return { action: 'sell', pct: 100 };
  }

  // Trailing stop: this asset's close 5% below its highest close since entry — sell the whole position.
  if (k > v.peakClose) v.peakClose = k;
  if (k * 100n < v.peakClose * TRAIL_NUM) {
    v.exited = true;
    v.exitClose = k;
    v.pending = { side: 'sell', amount: v.qty, t: tt };
    return { action: 'sell', pct: 100 };
  }

  return HOLD;
}

for await (const line of stdinLines()) {
  // Wait for the pipe to take the answer before reading on: one line out per line in, in lockstep.
  if (!process.stdout.write(`${JSON.stringify(decide(line))}\n`)) await new Promise<void>((resolve) => process.stdout.once('drain', resolve));
}
