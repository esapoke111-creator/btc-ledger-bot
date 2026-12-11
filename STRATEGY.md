# Strategy

## What the bot does

The bot buys one third of its total holdings in each of ETH, SOL and RAY on
each asset's first candle, then holds those three positions behind two exit
rules only. It never re-enters, never adds to a position, and never trades on
a single candle's direction.

## The two exits

1. **Equity drawdown guard (3%).** Total holdings are the BTC balance plus
   every position valued at its latest close. The bot remembers the highest
   total holdings seen so far. Whenever total holdings fall below 97% of
   that peak, it sells 100% of every position it still holds (each asset as
   its line arrives). This is the insurance: in a falling market it caps the
   loss near 3% of peak instead of riding the assets down.
2. **Per-asset trailing stop (5%).** For each position the bot remembers the
   highest close since it bought in. Whenever that asset's close falls below
   95% of that peak close, it sells 100% of that position. This lets one
   asset be cut loose while the others keep running.

## What it does not do

- No entry after the first candle of an asset, and no re-entry after an
  exit. A position sold by the guard or the trailing stop stays sold.
- No trading on 15-minute candle direction, no EMA, no momentum signal.
  The practice window showed a one-candle momentum bot churning 440 trades
  and paying 0.23 BTC in fees for a score of 0.62; this bot makes 3 trades
  on the same window.
- No prediction of which asset will do best: the three buys are equal thirds,
  so no single asset's drawdown can sink the entry.

## Why this shape

The score is final BTC times (1 − worst drawdown), so a big final BTC is
worthless if it comes with a deep drawdown, and a flat entry scores 1.0 but
takes no prize without a trade. The practice window (2026-12-01 to
2026-12-04) trends up for all three assets against BTC (ETH +9.5%, SOL
+7.1%, RAY +9.9%), so holding captures the move; the guard and the trailing
stop cost nothing there — neither fires — and they are what protect the
entry if the final window trends down instead. On the practice window this
bot scores 1.0544 with a 2.45% worst drawdown and 3 filled trades; on a
mirror-image down window built from the same candles it scores 0.9379,
against 0.8231 for holding without the exits. The two parameters (3% and 5%)
were picked as round, wide thresholds, not fitted to the practice window:
a 2% guard fires on ordinary noise and a 3% trailing stop sells into normal
dips, both of which cost score on the practice window.

## Mechanics the bot models

- An order fills at the open of the asset's next candle, with a 0.3% fee.
  The bot tracks its own pending orders and its BTC balance and positions,
  updating them only when the next candle for that asset shows the order
  filled (its close exactly 15 minutes after the order's candle). An order
  whose asset has no candle at the next step is treated as rejected.
- A buy's spend is floor(total holdings × 33 / 100) and is only sent when
  it fits the BTC balance less the spends of buys still waiting to fill.
- A sell of 100% always closes the whole position.
- All arithmetic is exact integers (BigInt). The bot is fully deterministic:
  no randomness, no clock, no network.
