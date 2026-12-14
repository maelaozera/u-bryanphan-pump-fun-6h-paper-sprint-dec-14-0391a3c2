// Lantern Rotation: confirmed-momentum paper bot for pump.fun replay.
// Zero dependencies. Deterministic: decisions depend only on harness batches.
// Idea: most new curves die; a few keep attracting fresh buyers for a while.
// We only join after broad, repeated buying has already shown up, we refuse
// curves the creator is exiting or one wallet dominates, we size by the
// 1%-of-real-reserve cap, and we let winners run with a wide trailing exit
// while cutting losers at a fixed loss. A small late "filler" mode keeps
// the 20-coin round-trip guardrail reachable without risking much.

type AnyRec = Record<string, any>;

interface Coin {
  mint: string;
  creator: string;
  bornSlot: number;
  firstSlot: number;
  lastSlot: number;
  trades: number;
  buys: number;
  sells: number;
  buySol: number;
  sellSol: number;
  recentBuy: number;
  recentSell: number;
  recentStamp: number;
  buyers: Map<string, number>;
  sellers: Set<string>;
  creatorSold: number;
  firstPrice: number;
  peakPrice: number;
  price: number;
  realSol: number;
  virtualSol: number;
  virtualTok: number;
  complete: boolean;
  tried: boolean;
}

interface Held {
  mint: string;
  entrySlot: number;
  costSol: number;
  peakValue: number;
  filler: boolean;
  selling: boolean;
}

const LAMPORTS = 1_000_000_000;
const coins = new Map<string, Coin>();
const held = new Map<string, Held>();
const pendingBuy = new Map<string, { mint: string; filler: boolean }>();
const pendingSell = new Set<string>();
let orderSeq = 0;
let startSlot = -1;
let cashSol = 10;
let maxOpen = 5;
let maxOrders = 16;
let capBps = 100;
let roundTrips = 0;
const boughtMints = new Set<string>();

function num(value: unknown): number {
  const n = Number(value ?? 0);
  return Number.isFinite(n) ? n : 0;
}

function solOf(value: unknown): number {
  return num(value) / LAMPORTS;
}

function decayTo(coin: Coin, slot: number): void {
  if (slot <= coin.recentStamp) return;
  const factor = Math.pow(0.5, (slot - coin.recentStamp) / 280);
  coin.recentBuy *= factor;
  coin.recentSell *= factor;
  coin.recentStamp = slot;
}

function freshCoin(mint: string, slot: number): Coin {
  const coin: Coin = {
    mint,
    creator: '',
    bornSlot: slot,
    firstSlot: slot,
    lastSlot: slot,
    trades: 0,
    buys: 0,
    sells: 0,
    buySol: 0,
    sellSol: 0,
    recentBuy: 0,
    recentSell: 0,
    recentStamp: slot,
    buyers: new Map(),
    sellers: new Set(),
    creatorSold: 0,
    firstPrice: 0,
    peakPrice: 0,
    price: 0,
    realSol: 0,
    virtualSol: 0,
    virtualTok: 0,
    complete: false,
    tried: false,
  };
  coins.set(mint, coin);
  return coin;
}

function priceFrom(virtualSol: number, virtualTok: number): number {
  if (virtualSol <= 0 || virtualTok <= 0) return 0;
  return virtualSol / virtualTok;
}

function noteReserves(coin: Coin, ev: AnyRec): void {
  coin.virtualSol = solOf(ev.virtual_quote_reserves ?? ev.virtual_sol_reserves);
  coin.virtualTok = num(ev.virtual_token_reserves);
  coin.realSol = solOf(ev.real_quote_reserves ?? ev.real_sol_reserves);
  const p = priceFrom(coin.virtualSol, coin.virtualTok);
  if (p > 0) {
    if (coin.firstPrice <= 0) coin.firstPrice = p;
    coin.price = p;
    if (p > coin.peakPrice) coin.peakPrice = p;
  }
}

function onCreate(ev: AnyRec): void {
  const coin = coins.get(ev.mint) ?? freshCoin(ev.mint, num(ev.slot));
  coin.creator = String(ev.creator ?? ev.user ?? '');
  coin.bornSlot = num(ev.slot);
  coin.lastSlot = num(ev.slot);
  noteReserves(coin, ev);
  coin.realSol = 0;
}

function onTrade(ev: AnyRec): void {
  const slot = num(ev.slot);
  const coin = coins.get(ev.mint) ?? freshCoin(ev.mint, slot);
  decayTo(coin, slot);
  coin.lastSlot = slot;
  coin.trades += 1;
  const amount = solOf(ev.quote_amount ?? ev.sol_amount);
  const user = String(ev.user ?? '');
  if (ev.is_buy) {
    coin.buys += 1;
    coin.buySol += amount;
    coin.recentBuy += amount;
    if (user) coin.buyers.set(user, (coin.buyers.get(user) ?? 0) + amount);
  } else {
    coin.sells += 1;
    coin.sellSol += amount;
    coin.recentSell += amount;
    if (user) coin.sellers.add(user);
    if (user && coin.creator && user === coin.creator) {
      coin.creatorSold += amount;
    }
  }
  if (!coin.creator && ev.creator) coin.creator = String(ev.creator);
  noteReserves(coin, ev);
}

function onComplete(ev: AnyRec): void {
  const coin = coins.get(ev.mint) ?? freshCoin(ev.mint, num(ev.slot));
  coin.complete = true;
  coin.lastSlot = num(ev.slot);
}

function onMark(mark: AnyRec): void {
  const coin = coins.get(mark.mint);
  if (!coin) return;
  noteReserves(coin, mark);
}

// Estimated SOL back from selling `tokens` now, constant-product style,
// after roughly 1.3% curve fees. Used only for exit decisions.
function exitValue(coin: Coin, tokens: number): number {
  if (tokens <= 0 || coin.virtualTok <= 0 || coin.virtualSol <= 0) return 0;
  const gross = (coin.virtualSol * tokens) / (coin.virtualTok + tokens);
  return gross * 0.987;
}

function topBuyerShare(coin: Coin): number {
  if (coin.buySol <= 0) return 1;
  let top = 0;
  for (const v of coin.buyers.values()) if (v > top) top = v;
  return top / coin.buySol;
}

function creatorDumped(coin: Coin): boolean {
  return coin.creatorSold > Math.max(0.18, coin.buySol * 0.05);
}

interface Candidate {
  coin: Coin;
  score: number;
  filler: boolean;
}

function mainCandidate(coin: Coin, slot: number): Candidate | null {
  if (coin.complete || coin.tried || held.has(coin.mint)) return null;
  const age = slot - coin.bornSlot;
  if (age < 55 || age > 6500) return null;
  if (slot - coin.lastSlot > 35) return null;
  if (coin.realSol < 6 || coin.realSol > 75) return null;
  if (coin.trades < 14 || coin.buyers.size < 7) return null;
  if (coin.buys < coin.sells * 1.15) return null;
  const flow = coin.buySol / Math.max(0.001, coin.sellSol);
  if (flow < 1.35) return null;
  decayTo(coin, slot);
  const recentFlow = coin.recentBuy / Math.max(0.001, coin.recentSell);
  if (recentFlow < 1.08) return null;
  if (coin.recentBuy < 0.35) return null;
  if (coin.firstPrice <= 0 || coin.price <= 0) return null;
  const momentum = coin.price / coin.firstPrice;
  if (momentum < 1.14 || momentum > 6.5) return null;
  if (coin.price < coin.peakPrice * 0.87) return null;
  if (creatorDumped(coin)) return null;
  if (topBuyerShare(coin) > 0.44) return null;
  const netRecent = coin.recentBuy - coin.recentSell;
  const liquidity = Math.log10(coin.realSol + 1);
  const breadth = Math.min(2, coin.buyers.size / 10);
  const freshness = 1 / (1 + (slot - coin.lastSlot) / 25);
  const momQuality = Math.min(2.2, Math.sqrt(momentum));
  const score = netRecent * liquidity * breadth * freshness * momQuality;
  if (!(score > 0)) return null;
  return { coin, score, filler: false };
}

function fillerCandidate(coin: Coin, slot: number): Candidate | null {
  if (coin.complete || coin.tried || held.has(coin.mint)) return null;
  const age = slot - coin.bornSlot;
  if (age < 30 || age > 9000) return null;
  if (slot - coin.lastSlot > 60) return null;
  if (coin.realSol < 2.6 || coin.realSol > 90) return null;
  if (coin.trades < 7 || coin.buyers.size < 4) return null;
  const flow = coin.buySol / Math.max(0.001, coin.sellSol);
  if (flow < 1.0) return null;
  decayTo(coin, slot);
  if (coin.recentBuy < 0.12) return null;
  if (coin.firstPrice <= 0 || coin.price <= 0) return null;
  if (coin.price < coin.peakPrice * 0.8) return null;
  const score = (coin.recentBuy - coin.recentSell * 0.7) * Math.log10(coin.realSol + 1);
  if (!(score > 0)) return null;
  return { coin, score, filler: true };
}

function shouldExit(coin: Coin, pos: Held, tokens: number, slot: number): boolean {
  if (coin.complete) return false;
  const value = exitValue(coin, tokens);
  if (value > pos.peakValue) pos.peakValue = value;
  const gain = pos.costSol > 0 ? value / pos.costSol - 1 : 0;
  const peakGain = pos.costSol > 0 ? pos.peakValue / pos.costSol - 1 : 0;
  const heldSlots = slot - pos.entrySlot;
  if (coin.creatorSold > 0.3 && gain < 0.6) return true;
  if (pos.filler) {
    if (gain >= 0.09 || gain <= -0.09) return true;
    return heldSlots > 900;
  }
  if (gain >= 1.8) return true;
  if (gain <= -0.24) return true;
  if (peakGain >= 0.55 && gain <= peakGain - 0.35) return true;
  if (heldSlots > 6500) return true;
  if (heldSlots > 1800 && gain < -0.08) return true;
  return false;
}

function handleFills(fills: AnyRec[], slot: number): void {
  for (const fill of fills) {
    const id = String(fill.client_id ?? '');
    if (pendingBuy.has(id)) {
      const info = pendingBuy.get(id)!;
      pendingBuy.delete(id);
      if (fill.status === 'filled') {
        boughtMints.add(info.mint);
        held.set(info.mint, {
          mint: info.mint,
          entrySlot: slot,
          costSol: solOf(fill.quote_lamports),
          peakValue: solOf(fill.quote_lamports),
          filler: info.filler,
          selling: false,
        });
      }
    }
    if (pendingSell.has(id)) {
      pendingSell.delete(id);
      const pos = held.get(fill.mint);
      if (pos) pos.selling = false;
      if (fill.status === 'filled') {
        if (boughtMints.has(fill.mint)) roundTrips += 1;
        held.delete(fill.mint);
      }
    }
    if (id.startsWith('_')) {
      held.delete(fill.mint);
    }
  }
}

function decide(batch: AnyRec): AnyRec[] {
  const slot = num(batch.slot);
  if (startSlot < 0) startSlot = slot;
  const elapsed = slot - startSlot;
  const orders: AnyRec[] = [];
  const account: AnyRec = batch.account ?? {};
  cashSol = solOf(account.cash_lamports ?? cashSol * LAMPORTS);
  const positions = new Map<string, number>();
  for (const p of account.positions ?? []) {
    positions.set(String(p.mint), num(p.token_amount));
  }
  // Reconcile held records with the account the harness reports.
  for (const mint of [...held.keys()]) {
    if (!positions.has(mint) && !pendingSellMint(mint)) held.delete(mint);
  }
  for (const [mint, tokens] of positions) {
    if (!held.has(mint)) {
      held.set(mint, {
        mint,
        entrySlot: slot,
        costSol: 0.05,
        peakValue: 0.05,
        filler: false,
        selling: false,
      });
    }
    void tokens;
  }
  // Exits first: freeing a slot matters more than a fresh entry.
  for (const [mint, tokens] of positions) {
    if (orders.length >= maxOrders) break;
    const coin = coins.get(mint);
    const pos = held.get(mint);
    if (!coin || !pos || pos.selling || tokens <= 0) continue;
    if (!shouldExit(coin, pos, tokens, slot)) continue;
    orderSeq += 1;
    const id = 's' + orderSeq;
    pendingSell.add(id);
    pos.selling = true;
    orders.push({
      side: 'sell',
      client_id: id,
      mint,
      token_amount: String(Math.floor(tokens)),
      max_slippage_bps: 1400,
    });
  }
  if (elapsed > 50500) return orders;
  const committed = new Set<string>([...positions.keys()]);
  for (const info of pendingBuy.values()) committed.add(info.mint);
  let room = maxOpen - committed.size;
  if (room <= 0) return orders;
  const candidates: Candidate[] = [];
  for (const coin of coins.values()) {
    const c = mainCandidate(coin, slot);
    if (c) candidates.push(c);
  }
  // Guardrail filler: only when the projected round-trip count is short.
  const projected = roundTrips + held.size + pendingBuy.size;
  const needFiller = elapsed > 15000 && projected < 25;
  if (needFiller && candidates.length < 2) {
    for (const coin of coins.values()) {
      const c = fillerCandidate(coin, slot);
      if (c) candidates.push(c);
    }
  }
  candidates.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return a.coin.mint < b.coin.mint ? -1 : 1;
  });
  let opened = 0;
  for (const cand of candidates) {
    if (room <= 0 || opened >= 2 || orders.length >= maxOrders) break;
    const coin = cand.coin;
    const capSol = (coin.realSol * capBps) / 10000;
    const target = cand.filler ? 0.03 : 0.8;
    let size = Math.min(target, capSol * 0.98, cashSol * 0.35);
    if (size < 0.011) continue;
    size = Math.floor(size * LAMPORTS) / LAMPORTS;
    orderSeq += 1;
    const id = 'b' + orderSeq;
    pendingBuy.set(id, { mint: coin.mint, filler: cand.filler });
    coin.tried = true;
    cashSol -= size;
    room -= 1;
    opened += 1;
    orders.push({
      side: 'buy',
      client_id: id,
      mint: coin.mint,
      quote_lamports: String(Math.floor(size * LAMPORTS)),
      max_slippage_bps: cand.filler ? 900 : 650,
    });
  }
  return orders;
}

function pendingSellMint(mint: string): boolean {
  const pos = held.get(mint);
  return Boolean(pos && pos.selling);
}

function onHello(msg: AnyRec): void {
  cashSol = solOf(msg.capital?.lamports ?? 10 * LAMPORTS);
  maxOpen = num(msg.caps?.max_open_positions) || 5;
  maxOrders = num(msg.caps?.max_orders_per_batch) || 16;
  capBps = num(msg.caps?.max_order_bps_of_real_reserve) || 100;
}

function onBatch(msg: AnyRec): void {
  const slot = num(msg.slot);
  handleFills(msg.fills ?? [], slot);
  for (const mark of msg.marks ?? []) onMark(mark);
  for (const ev of msg.events ?? []) {
    if (ev.event === 'CreateEvent') onCreate(ev);
    else if (ev.event === 'TradeEvent') onTrade(ev);
    else if (ev.event === 'CompleteEvent') onComplete(ev);
  }
  const orders = decide(msg);
  const reply = { type: 'reply', seq: msg.seq, orders };
  process.stdout.write(JSON.stringify(reply) + '\n');
}

let buffer = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk: string) => {
  buffer += chunk;
  let idx = buffer.indexOf('\n');
  while (idx >= 0) {
    const line = buffer.slice(0, idx).trim();
    buffer = buffer.slice(idx + 1);
    idx = buffer.indexOf('\n');
    if (!line) continue;
    let msg: AnyRec;
    try {
      msg = JSON.parse(line) as AnyRec;
    } catch {
      continue;
    }
    if (msg.type === 'hello') onHello(msg);
    else if (msg.type === 'batch') onBatch(msg);
    else if (msg.type === 'done') process.exit(0);
  }
});
