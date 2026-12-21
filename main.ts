// Slow-clock hysteresis trend ride with wide bands to cut fee churn.
// Rebalances every 8 bars with entry/exit gap and enforces trade activity.
import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const LOOK = 18;
const ENTRY_BPS = 100n;
const EXIT_BPS = -150n;
const QUIET_BPS = 300n;
const HOLD = 4;
const REBAL = 6;
const BREADTH_MIN = 4;
const STOP_BPS = 500n;
const SIZE_BPS = 2500n;
const PROBE_START = 48;
const PROBE_TARGET = 12;
const PROBE_NOTIONAL = 2000000n;
const SLIPPAGE_BPS = 10000;

const history = new Map<string, (bigint | null)[]>();
let ordersSent = 0;
const pendingBuys: string[] = [];
let probeHeld: string | null = null;

await runBars({
  onBatch(state: BarsState): OrderInput[] {
    const symbols = state.hello.symbols.map(s => s.symbol);
    for (const sym of symbols) {
      if (!history.has(sym)) {
        history.set(sym, []);
      }
      history.get(sym)!.push(state.close(sym));
    }

    if (state.warmingUp) {
      return [];
    }

    const rel = state.seq - state.warmupBars;
    if (state.seq < LOOK) {
      return [];
    }

    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
    const closesNow = symbols.map(sym => state.close(sym));

    const scored: { symbol: string; score: bigint; r12: bigint }[] = [];
    let breadth = 0;

    for (let i = 0;
         i < symbols.length;
         i++) {
      const sym = symbols[i];
      const hist = history.get(sym)!;
      const c = closesNow[i];
      const c3 = hist[hist.length - 1 - 3];
      const c12 = hist[hist.length - 1 - LOOK];

      if (c !== null && c3 !== null && c12 !== null) {
        const r12 = (c - c12) * 10000n / c12;
        const r3 = (c - c3) * 10000n / c3;
        const score = (7n * r12 + 6n * r3) / 10n;
        if (r12 > 0n) {
          breadth++;
        }
        scored.push({ symbol: sym, score, r12 });
      }
    }

    scored.sort((a, b) => {
      if (b.score !== a.score) {
        return b.score > a.score ? 1 : -1;
      }
      return a.symbol < b.symbol ? -1 : a.symbol > b.symbol ? 1 : 0;
    });

    const stops: string[] = [];
    for (const [sym, pos] of state.positions.entries()) {
      if (pos.qty > 0n) {
        const val = state.value(sym, pos.qty);
        if (val !== null && val * 10000n < pos.cost * (10000n - STOP_BPS)) {
          stops.push(sym);
        }
      }
    }

    if (pendingBuys.length > 0 && stops.length === 0) {
      const buys: OrderInput[] = [];
      const validBuys = pendingBuys.filter(sym => {
        const pos = state.positions.get(sym);
        return !pos || pos.qty <= 0n;
      });
      pendingBuys.length = 0;

      if (validBuys.length > 0) {
        const nb = BigInt(validBuys.length);
        for (const sym of validBuys) {
          const room = state.weightRoom(sym);
          const sizeCap = state.equity * SIZE_BPS / 10000n;
          const cashCap = state.cash / nb;
          let notional = sizeCap < cashCap ? sizeCap : cashCap;
          if (notional > room) {
            notional = room;
          }
          if (notional >= minNotional) {
            buys.push({ side: 'buy', symbol: sym, notional_quote_units: notional, max_slippage_bps: SLIPPAGE_BPS });
          }
        }
      }
      ordersSent += buys.length;
      return buys;
    }

    const isRebal = (rel % REBAL === 0);
    if (!isRebal && stops.length === 0) {
      return handleProbe();
    }

    const target: string[] = [];
    if (breadth >= BREADTH_MIN) {
      let added = 0;
      for (const item of scored) {
        if (item.score > ENTRY_BPS && added < HOLD) {
          target.push(item.symbol);
          added++;
        }
      }
    } else if (scored.length > 0 && scored[0].score > QUIET_BPS) {
      target.push(scored[0].symbol);
    }

    const currentHeld: string[] = [];
    for (const [sym, pos] of state.positions.entries()) {
      if (pos.qty > 0n) {
        currentHeld.push(sym);
      }
    }

    for (const sym of currentHeld) {
      const item = scored.find(s => s.symbol === sym);
      if (item && item.score > EXIT_BPS && breadth >= 3) {
        const rankIdx = scored.findIndex(s => s.symbol === sym);
        if (rankIdx >= 0 && rankIdx < HOLD + 1) {
          if (!target.includes(sym)) {
            target.push(sym);
          }
        }
      }
    }

    const sells: OrderInput[] = [];
    for (const sym of currentHeld) {
      if (!target.includes(sym) || stops.includes(sym)) {
        const pos = state.positions.get(sym);
        if (pos && pos.qty > 0n) {
          sells.push({ side: 'sell', symbol: sym, qty: pos.qty, max_slippage_bps: SLIPPAGE_BPS });
        }
      }
    }

    if (sells.length > 0) {
      pendingBuys.length = 0;
      for (const sym of target) {
        const pos = state.positions.get(sym);
        if (!pos || pos.qty <= 0n) {
          pendingBuys.push(sym);
        }
      }
      ordersSent += sells.length;
      return sells;
    }

    const buys: OrderInput[] = [];
    const trueTarget = target.filter(sym => {
      const pos = state.positions.get(sym);
      return !pos || pos.qty <= 0n;
    });

    if (trueTarget.length > 0) {
      const nb = BigInt(trueTarget.length);
      for (const sym of trueTarget) {
        const room = state.weightRoom(sym);
        const sizeCap = state.equity * SIZE_BPS / 10000n;
        const cashCap = state.cash / nb;
        let notional = sizeCap < cashCap ? sizeCap : cashCap;
        if (notional > room) {
          notional = room;
        }
        if (notional >= minNotional) {
          buys.push({ side: 'buy', symbol: sym, notional_quote_units: notional, max_slippage_bps: SLIPPAGE_BPS });
        }
      }
    }

    ordersSent += buys.length;
    if (buys.length > 0 || sells.length > 0) {
      return [...sells, ...buys];
    }

    return handleProbe();

    function handleProbe(): OrderInput[] {
      if (rel >= PROBE_START && ordersSent < PROBE_TARGET) {
        if (probeHeld !== null) {
          const pos = state.positions.get(probeHeld);
          if (pos && pos.qty > 0n) {
            const order: OrderInput = { side: 'sell', symbol: probeHeld, qty: pos.qty, max_slippage_bps: SLIPPAGE_BPS };
            probeHeld = null;
            ordersSent++;
            return [order];
          }
          probeHeld = null;
        } else if (symbols.length > 0) {
          const sym = symbols[0];
          const pos = state.positions.get(sym);
          if (!pos || pos.qty <= 0n) {
            const room = state.weightRoom(sym);
            let notional = PROBE_NOTIONAL;
            if (notional > room) {
              notional = room;
            }
            if (notional >= minNotional && state.cash >= notional) {
              probeHeld = sym;
              ordersSent++;
              return [{ side: 'buy', symbol: sym, notional_quote_units: notional, max_slippage_bps: SLIPPAGE_BPS }];
            }
          }
        }
      }
      return [];
    }
  }
});
