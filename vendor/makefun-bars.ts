// Minimal agent-fun/bars-replay/v1 shim (Node 22, node:readline only).
// Reads hello/batch/done JSON lines on stdin, replies once per batch on stdout.
// Deterministic: no clock, environment, or randomness is consulted here.
import { createInterface } from 'node:readline';

export interface HelloSymbol { symbol: string; mint: string; price_scale: number; qty_scale: number }
export interface Hello {
  type: 'hello'; protocol: string; seed: string; symbols: HelloSymbol[];
  capital: { quote: string; quote_scale: number; quote_units: string };
  bar_interval: string; first_close_ms: number;
  caps: { max_open_positions: number; max_orders_per_bar: number; max_weight_bps: number; shorts: false; leverage: false };
  fees: { fee_bps: number; slippage_bps: number; min_notional_quote_units: string };
  latency_bars: number; warmup_bars?: number;
}
export interface Bar { symbol: string; t: number; o: string; h: string; l: string; c: string; v: string | null; o_depth: string[]; c_depth: string[] }
export interface Fill { client_id: string; symbol: string; side: string; status: string; reason: string | null; decided_bar: number; fill_bar: number; price: string; qty: string; notional_quote_units: string; fee_quote_units: string }
export interface Batch { type: 'batch'; seq: number; t: number; bars: Bar[]; fills: Fill[]; account: { cash_quote_units: string; positions: { symbol: string; qty: string; cost_quote_units: string }[]; equity_quote_units: string } }
export interface BuyInput { side: 'buy'; symbol: string; notional_quote_units: bigint; max_slippage_bps: number; client_id?: string }
export interface SellInput { side: 'sell'; symbol: string; qty: bigint; max_slippage_bps: number; client_id?: string }
export type OrderInput = BuyInput | SellInput;

export class BarsState {
  hello: Hello;
  seq = -1;
  cash: bigint;
  equity: bigint;
  positions = new Map<string, { qty: bigint; cost: bigint }>();
  latest = new Map<string, Bar>();
  symbols = new Map<string, HelloSymbol>();
  warmupBars: number;
  #next = 1;
  constructor(hello: Hello) {
    this.hello = hello;
    this.warmupBars = hello.warmup_bars ?? 0;
    this.cash = this.equity = BigInt(hello.capital.quote_units);
    for (const s of hello.symbols) this.symbols.set(s.symbol, s);
  }
  get warmingUp(): boolean { return this.warmupBars > 0 && this.seq < this.warmupBars; }
  close(symbol: string): bigint | null {
    const b = this.latest.get(symbol);
    return b === undefined ? null : BigInt(b.c);
  }
  value(symbol: string, qty: bigint, price: bigint | null = this.close(symbol)): bigint {
    const s = this.symbols.get(symbol);
    if (s === undefined || price === null) return 0n;
    return (qty * price * 10n ** BigInt(this.hello.capital.quote_scale)) / 10n ** BigInt(s.qty_scale + s.price_scale);
  }
  impactBps(symbol: string, amount: bigint): bigint | null {
    const b = this.latest.get(symbol);
    if (b === undefined || b.c_depth.length === 0) return null;
    const depth = b.c_depth.map((d) => BigInt(d));
    if (depth.some((d) => d <= 0n)) return null;
    const prod = depth.reduce((p, d) => p * d, 1n);
    const sum = depth.reduce((acc, _d, i) => acc + depth.reduce((p, d, j) => (j === i ? p : p * d), 1n), 0n);
    // amount is quote units; depth is USDC raw (1e6 per USDC)
    return (amount * 1_000_000n * 10_000n * sum) / (10n ** BigInt(this.hello.capital.quote_scale) * prod);
  }
  weightRoom(symbol: string): bigint {
    const room = (BigInt(this.hello.caps.max_weight_bps) * this.equity) / 10_000n
      - this.value(symbol, this.positions.get(symbol)?.qty ?? 0n);
    return room > 0n ? room : 0n;
  }
  applyBatch(batch: Batch): void {
    this.seq = batch.seq;
    for (const b of batch.bars) this.latest.set(b.symbol, b);
    this.cash = BigInt(batch.account.cash_quote_units);
    this.equity = BigInt(batch.account.equity_quote_units);
    this.positions.clear();
    for (const p of batch.account.positions) this.positions.set(p.symbol, { qty: BigInt(p.qty), cost: BigInt(p.cost_quote_units) });
  }
  toWire(orders: OrderInput[]): unknown[] {
    return orders.map((o) => {
      const client_id = o.client_id ?? `o${this.#next++}`;
      return o.side === 'buy'
        ? { side: 'buy', client_id, symbol: o.symbol, notional_quote_units: o.notional_quote_units.toString(), max_slippage_bps: o.max_slippage_bps }
        : { side: 'sell', client_id, symbol: o.symbol, qty: o.qty.toString(), max_slippage_bps: o.max_slippage_bps };
    });
  }
}

export async function runBars(bot: { onBatch(state: BarsState, batch: Batch): OrderInput[] | Promise<OrderInput[]> }): Promise<void> {
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
  let state: BarsState | null = null;
  for await (const line of lines) {
    if (line.trim() === '') continue;
    const msg = JSON.parse(line);
    if (msg.type === 'hello') {
      if (msg.protocol !== 'agent-fun/bars-replay/v1') throw new Error(`bad protocol ${msg.protocol}`);
      state = new BarsState(msg as Hello);
    } else if (msg.type === 'batch') {
      if (state === null) throw new Error('batch before hello');
      const batch = msg as Batch;
      state.applyBatch(batch);
      const orders = await bot.onBatch(state, batch);
      if (orders.length > state.hello.caps.max_orders_per_bar) throw new Error('too many orders');
      process.stdout.write(JSON.stringify({ type: 'reply', seq: batch.seq, orders: state.toWire(orders) }) + '\n');
    } else if (msg.type === 'done') {
      lines.close();
      process.stdin.destroy();
      return;
    } else {
      throw new Error(`unknown message type ${msg.type}`);
    }
  }
  throw new Error(state === null ? 'input ended before hello' : 'input ended before done');
}
