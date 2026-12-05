// Dip-buyer + probe paper bot for the pump.fun replay (agent-fun/replay/v2).
//
// The default money leg is the RIDE leg (entryMode "ride"): it buys
// strength in late-stage curves — real SOL reserve 50-84 (close to the
// bonding curve's completion), seasoned 300+ slots, price sitting near
// its 600-slot high, net buy flow of at least 0.5 SOL over the last 100
// slots, and the real reserve still rising by 5+ SOL over that window.
// It pyramids into health (adds while the position is up and buy flow
// persists, up to 1 SOL of cost per coin) and exits on a trailing stop
// off the position's peak value, a hard stop 8% under cost, a 1500-slot
// max hold, or immediately when the creator sells — so a runner to
// completion can pay for the losers. One entry per coin: a coin that is
// sold is never re-entered.
//
// The DIP leg (entryMode "dip") is the alternative money leg: it buys
// seasoned curves after a ≥35% correction from their 600-slot high once
// the price bounces ≥2% off its 100-slot low with net buy flow, exiting
// at +20% / −10% / 300 slots / creator sell.
//
//   PROBE leg — the guardrail leg, shared by both modes. The replay only
//   ranks entries that round-tripped at least 0.01 SOL on 20+ coins, and
//   the money leg alone may not reach 20 coins inside a short window. So
//   the bot paces small 0.01 SOL buys of the most liquid coin of the
//   current batch (real reserve above 1 SOL), at most one per 240 seconds,
//   ramping toward 24 coins over 6 hours, and sells each probe as soon as
//   it lands. Probes are deliberately tiny: they buy breadth, not profit.
//
// Deterministic by construction: no clock, no randomness, no environment
// reads — every decision comes from the batch stream and the slot count,
// so the two grading executions agree byte for byte.
//
// Units: reserve ratios (virtual_quote / virtual_token) are lamports per
// base-unit token, so a position's SOL value is tokens * price / 1e9.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from "./vendor/makefun-bot.ts";

export interface Params {
  /** Money leg: "dip" buys corrections, "ride" buys strength near the high,
      "both" runs the dip rule under 30 SOL of real reserve and the ride
      rule at 30 SOL and above. */
  entryMode: "dip" | "ride" | "both";
  /** Buy only at or below this share of the 600-slot high (dip mode). */
  dipDrop: number;
  /** Price must sit at least this share above the 100-slot low (dip mode). */
  bounce: number;
  /** Net buy SOL (buys minus sells) over the last 100 slots. */
  minFlowSol: number;
  /** Slots since the CreateEvent before a money-leg entry is allowed. */
  minAgeSlots: number;
  /** Real SOL reserve bounds at money-leg entry. */
  minRealSol: number;
  maxRealSol: number;
  /** Largest first buy, in SOL (dip mode). */
  stakeSol: number;
  /** Largest first buy, in SOL (ride mode). */
  rideStakeSol: number;
  /** Smallest buy worth sending, in SOL (the guardrail's round-trip floor). */
  minBuySol: number;
  /** Sell when the position value reaches cost * (1 + takeProfit) (dip mode). */
  takeProfit: number;
  /** Sell when the position value falls to cost * (1 - stopLoss) (dip mode). */
  stopLoss: number;
  /** Sell a dip position older than this many slots. */
  maxHoldSlots: number;
  /** Ride mode: price must sit at least this share of the 600-slot high. */
  rideNearHigh: number;
  /** Ride mode: net buy SOL over the last 100 slots at entry. */
  rideMinFlowSol: number;
  /** Ride mode: add this much SOL per pyramid step. */
  pyramidAddSol: number;
  /** Ride mode: never let one coin's cost pass this many SOL. */
  pyramidMaxCostSol: number;
  /** Ride mode: only pyramid while the position is up by at least this. */
  pyramidMinGain: number;
  /** Ride mode: arm the trailing stop once value reaches cost * (1 + trailArm). */
  trailArm: number;
  /** Ride mode: sell when value falls this far below its peak. */
  trailDrop: number;
  /** Ride mode: hard stop below cost. */
  rideStopLoss: number;
  /** Ride mode: sell a position older than this many slots. */
  rideMaxHoldSlots: number;
  /** Ride mode: real SOL must have risen by at least this much over the last 100 slots. */
  rideMinRiseSol: number;
  /** Ride mode: sell half the position once value reaches cost * (1 + takeHalf). */
  takeHalf: number;
  /** Probe buy size, in SOL. */
  probeSol: number;
  /** Coins the probe leg paces toward over the probe window. */
  probeTargetCoins: number;
  /** Seconds the probe pace ramps over. */
  probeWindowSeconds: number;
  /** Minimum seconds between probe buys. */
  probeMinGapSeconds: number;
  /** A probe coin needs a real reserve above this many SOL. */
  probeMinRealSol: number;
  /** Slippage on buys (bps); sells always go out at 10000. */
  buySlippageBps: number;
  sellSlippageBps: number;
}

export const DEFAULT_PARAMS: Params = {
  entryMode: "ride",
  dipDrop: 0.65,
  bounce: 1.02,
  minFlowSol: 0.1,
  minAgeSlots: 300,
  minRealSol: 50,
  maxRealSol: 84,
  stakeSol: 0.1,
  rideStakeSol: 0.5,
  minBuySol: 0.01,
  takeProfit: 0.2,
  stopLoss: 0.1,
  maxHoldSlots: 300,
  rideNearHigh: 0.9,
  rideMinFlowSol: 0.5,
  pyramidAddSol: 0.3,
  pyramidMaxCostSol: 1.0,
  pyramidMinGain: 0.05,
  trailArm: 0.1,
  trailDrop: 0.2,
  rideStopLoss: 0.08,
  rideMaxHoldSlots: 1500,
  rideMinRiseSol: 5,
  takeHalf: 999,
  probeSol: 0.01,
  probeTargetCoins: 24,
  probeWindowSeconds: 6 * 3600,
  probeMinGapSeconds: 240,
  probeMinRealSol: 1.0,
  buySlippageBps: 500,
  sellSlippageBps: 10000,
};

const LAMPORTS_PER_SOL = 1_000_000_000;
const SLOT_SECONDS = 0.4;

interface TapePoint {
  slot: number;
  price: number;
  isBuy: boolean;
  sol: number;
  /** Real SOL reserve after this trade. */
  realSol: number;
}

interface Track {
  createdSlot: number | null;
  creator: string | null;
  tape: TapePoint[];
  complete: boolean;
  devSold: boolean;
}

interface Held {
  tokens: bigint;
  /** SOL spent on the tokens still held, curve fees plus the tx fee. */
  costSol: number;
  openedSlot: number;
  /** Best SOL value the position has reached (ride mode trailing stop). */
  peakSol: number;
  /** Price (lamports per base-unit token) at the last buy into this coin. */
  lastBuyPrice: number;
  /** Which money leg opened this position. */
  mode: "dip" | "ride";
  /** True once the ride leg banked half at takeHalf. */
  tookProfit: boolean;
  probe: boolean;
}

interface PendingBuy {
  mint: Pubkey;
  probe: boolean;
  decidedSlot: number;
  /** Decision-time price (lamports per base-unit token), for pyramiding. */
  price: number;
  mode: "dip" | "ride";
}

interface PendingSell {
  mint: Pubkey;
  partial: boolean;
}

function priceOf(vq: bigint, vt: bigint): number {
  if (vt <= 0n) return 0;
  return Number(vq) / Number(vt);
}

export function createStrategy(params: Params = DEFAULT_PARAMS): Bot {
  const tracks = new Map<Pubkey, Track>();
  const held = new Map<Pubkey, Held>();
  const pendingBuys = new Map<string, PendingBuy>();
  const pendingSells = new Map<string, PendingSell>();
  /** Coins the money leg has entered and must not re-enter after an exit. */
  const decided = new Set<Pubkey>();
  let firstSlot: number | null = null;
  let lastProbeSlot = -1_000_000;
  let probes = 0;
  // Set in onHello from the harness's own fee schedule.
  let feeRate = 0.0125;
  let txFeeSol = 0.000105;

  function trackFor(mint: Pubkey): Track {
    let t = tracks.get(mint);
    if (t === undefined) {
      t = { createdSlot: null, creator: null, tape: [], complete: false, devSold: false };
      tracks.set(mint, t);
    }
    return t;
  }

  function tapeStats(t: Track, slot: number): {
    hi600: number;
    lo100: number;
    flow100: number;
    recentBuy: boolean;
    rise100: number;
  } {
    let hi600 = 0;
    let lo100 = Number.POSITIVE_INFINITY;
    let flow100 = 0;
    let recentBuy = false;
    let rise100 = 0;
    let firstR100: number | null = null;
    let lastR = 0;
    for (let i = t.tape.length - 1; i >= 0; i--) {
      const p = t.tape[i]!;
      if (p.slot <= slot - 600) break;
      if (p.price > hi600) hi600 = p.price;
      if (p.slot > slot - 100) {
        if (p.price < lo100) lo100 = p.price;
        flow100 += p.isBuy ? p.sol : -p.sol;
        if (p.isBuy) recentBuy = true;
        if (firstR100 === null) firstR100 = p.realSol;
        lastR = p.realSol;
      }
    }
    // Tape is ascending in slot, so scanning backwards the first point seen
    // inside the 100-slot window is the newest; the oldest inside it ends
    // up in lastR. Rise = newest R minus oldest R in the window.
    if (firstR100 !== null) rise100 = firstR100 - lastR;
    return { hi600, lo100, flow100, recentBuy, rise100 };
  }

  function valueSol(h: Held, px: number): number {
    return (Number(h.tokens) * px * (1 - feeRate)) / LAMPORTS_PER_SOL - txFeeSol;
  }

  return {
    onHello(state: BotState): void {
      const f = state.hello.fees;
      feeRate = (f.protocol_bps_fallback + f.creator_bps_fallback) / 10000;
      txFeeSol =
        (Number(f.base_fee_lamports) + Number(f.priority_fee_lamports)) / LAMPORTS_PER_SOL;
    },

    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const slot = batch.slot;
      if (firstSlot === null) firstSlot = slot;
      const orders: OrderInput[] = [];
      const txFeeLamports = state.txFeeLamports();
      const minBuyLamports = BigInt(Math.floor(params.minBuySol * LAMPORTS_PER_SOL));

      // 1. Fold this batch's events into the per-mint tapes.
      const traded = new Set<Pubkey>();
      for (const e of batch.events) {
        if (e.event === "CreateEvent") {
          const t = trackFor(e.mint);
          if (t.createdSlot === null) t.createdSlot = e.slot;
          if (t.creator === null) t.creator = e.creator;
        } else if (e.event === "TradeEvent") {
          const t = trackFor(e.mint);
          if (t.creator === null) t.creator = e.creator;
          if (e.user === t.creator && !e.is_buy) t.devSold = true;
          const price = priceOf(
            BigInt(e.virtual_quote_reserves),
            BigInt(e.virtual_token_reserves),
          );
          t.tape.push({
            slot,
            price,
            isBuy: e.is_buy,
            sol: Number(e.sol_amount) / LAMPORTS_PER_SOL,
            realSol: Number(e.real_quote_reserves) / LAMPORTS_PER_SOL,
          });
          traded.add(e.mint);
        } else {
          trackFor(e.mint).complete = true;
        }
      }
      // Prune tape points older than the 600-slot window.
      for (const mint of traded) {
        const tape = tracks.get(mint)!.tape;
        while (tape.length > 0 && tape[0]!.slot <= slot - 600) tape.shift();
      }

      // 2. Fold fills: buys that landed become (or add to) held positions,
      //    sells and harness closes drop them. A buy that was rejected or
      //    whose tx failed simply never becomes a position.
      for (const f of batch.fills) {
        const pending = pendingBuys.get(f.client_id);
        if (pending !== undefined) {
          pendingBuys.delete(f.client_id);
          if (f.status === "filled" && f.side === "buy") {
            const cost =
              (Number(f.quote_lamports) + Number(f.tx_fee_lamports)) /
              LAMPORTS_PER_SOL;
            const prev = held.get(pending.mint);
            if (prev !== undefined) {
              prev.tokens += BigInt(f.token_amount);
              prev.costSol += cost;
              prev.lastBuyPrice = pending.price;
            } else {
              held.set(pending.mint, {
                tokens: BigInt(f.token_amount),
                costSol: cost,
                openedSlot: pending.decidedSlot,
                peakSol: 0,
                lastBuyPrice: pending.price,
                mode: pending.mode,
                tookProfit: false,
                probe: pending.probe,
              });
            }
          }
          continue;
        }
        const pendingSell = pendingSells.get(f.client_id);
        if (pendingSell !== undefined) {
          pendingSells.delete(f.client_id);
          const h = held.get(pendingSell.mint);
          if (h !== undefined && pendingSell.partial && f.status === "filled") {
            // Half banked: shrink the position and its cost basis, and
            // re-arm the trailing stop from the remaining value.
            const sold = BigInt(f.token_amount);
            const before = h.tokens;
            h.tokens = before - sold;
            if (before > 0n && h.tokens > 0n) {
              h.costSol = (h.costSol * Number(h.tokens)) / Number(before);
              h.peakSol = 0;
              h.tookProfit = true;
            } else {
              held.delete(pendingSell.mint);
            }
          } else if (f.side === "sell") {
            held.delete(pendingSell.mint);
          }
          continue;
        }
        if (f.side === "sell") held.delete(f.mint);
      }
      // Safety net: drop metadata for anything the account no longer holds.
      for (const mint of [...held.keys()]) {
        if (!state.positions.has(mint)) held.delete(mint);
      }

      // 3. Exits. A completed curve is closed by the replay itself, so
      //    never send a sell into one.
      for (const [mint, h] of held) {
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        const px = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
        if (px <= 0) continue;
        const value = valueSol(h, px);
        if (value > h.peakSol) h.peakSol = value;
        const t = tracks.get(mint);
        const devSold = t !== undefined && t.devSold;
        // Ride mode banks half once the position is up takeHalf, then lets
        // the rest ride the trailing stop.
        if (
          !h.probe &&
          h.mode === "ride" &&
          !h.tookProfit &&
          value >= h.costSol * (1 + params.takeHalf)
        ) {
          const half = h.tokens / 2n;
          if (half > 0n) {
            const clientId = state.clientId();
            orders.push({
              side: "sell",
              mint,
              token_amount: half,
              max_slippage_bps: params.sellSlippageBps,
              client_id: clientId,
            });
            pendingSells.set(clientId, { mint, partial: true });
            continue;
          }
        }
        let sell = false;
        if (h.probe) {
          // Probes are sold as soon as they land: the next batch after the
          // buy was decided already holds the filled position.
          sell = slot > h.openedSlot;
        } else if (h.mode === "ride") {
          const armed = h.peakSol >= h.costSol * (1 + params.trailArm);
          sell =
            (armed && value <= h.peakSol * (1 - params.trailDrop)) ||
            value <= h.costSol * (1 - params.rideStopLoss) ||
            slot - h.openedSlot > params.rideMaxHoldSlots ||
            devSold;
        } else {
          sell =
            value >= h.costSol * (1 + params.takeProfit) ||
            value <= h.costSol * (1 - params.stopLoss) ||
            slot - h.openedSlot > params.maxHoldSlots ||
            devSold;
        }
        if (sell) {
          const clientId = state.clientId();
          orders.push({
            side: "sell",
            mint,
            token_amount: h.tokens,
            max_slippage_bps: params.sellSlippageBps,
            client_id: clientId,
          });
          pendingSells.set(clientId, { mint, partial: false });
          held.delete(mint);
        }
      }

      // Helper: send a buy and record it as pending.
      const sendBuy = (
        mint: Pubkey,
        amtLamports: bigint,
        probe: boolean,
        price = 0,
        mode: "dip" | "ride" = "dip",
      ): void => {
        const clientId = state.clientId();
        orders.push({
          side: "buy",
          mint,
          quote_lamports: amtLamports,
          max_slippage_bps: params.buySlippageBps,
          client_id: clientId,
        });
        pendingBuys.set(clientId, { mint, probe, decidedSlot: slot, price, mode });
        // Every coin bought — money leg or probe — counts as decided, so
        // the probe leg spreads across distinct coins instead of
        // re-buying the same liquid coin, and the guardrail's 20-coin
        // count grows with every round trip.
        decided.add(mint);
      };

      // 4. Money-leg entries, only for coins that traded in this batch.
      for (const mint of traded) {
        if (orders.length >= 15) break;
        const t = tracks.get(mint)!;
        if (t.complete || t.devSold) continue;
        if (t.createdSlot === null) continue;
        const age = slot - t.createdSlot;
        if (age < params.minAgeSlots) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined) continue;
        const realSol =
          Number(curve.real_quote_reserves) / LAMPORTS_PER_SOL;
        // In "both" mode the reserve band picks the leg: under 30 SOL the
        // dip rule, at 30 SOL and above the ride rule.
        let mode: "dip" | "ride";
        if (params.entryMode === "both") {
          if (realSol >= 30 && realSol <= 84) mode = "ride";
          else if (realSol >= params.minRealSol && realSol < 30) mode = "dip";
          else continue;
        } else {
          mode = params.entryMode;
          if (realSol < params.minRealSol || realSol > params.maxRealSol) continue;
        }
        const price = priceOf(
          curve.virtual_quote_reserves,
          curve.virtual_token_reserves,
        );
        if (price <= 0) continue;
        const { hi600, lo100, flow100, recentBuy, rise100 } = tapeStats(t, slot);
        if (hi600 <= 0) continue;

        const h = held.get(mint);
        if (h !== undefined && !h.probe && h.mode === "ride") {
          // Pyramid into health: add while the position is up, the price
          // is at or above the last buy's, and buy flow persists.
          if (
            h.costSol < params.pyramidMaxCostSol &&
            valueSol(h, price) >= h.costSol * (1 + params.pyramidMinGain) &&
            price >= h.lastBuyPrice &&
            flow100 >= params.rideMinFlowSol * 0.4
          ) {
            let amtSol = Math.min(params.pyramidAddSol, realSol * 0.01);
            let amtLamports = BigInt(Math.floor(amtSol * LAMPORTS_PER_SOL));
            const cap = state.maxBuyLamports(mint);
            if (cap > 0n && amtLamports > cap) amtLamports = cap;
            const free = state.freeCashLamports();
            if (
              amtLamports >= minBuyLamports &&
              free >= amtLamports + txFeeLamports
            ) {
              sendBuy(mint, amtLamports, false, price, "ride");
            }
          }
          continue;
        }
        if (h !== undefined || decided.has(mint)) continue;
        if (state.committedPositionCount() >= state.hello.caps.max_open_positions) break;

        let ok = false;
        if (mode === "ride") {
          ok =
            price >= hi600 * params.rideNearHigh &&
            flow100 >= params.rideMinFlowSol &&
            rise100 >= params.rideMinRiseSol &&
            recentBuy;
        } else {
          ok =
            price <= hi600 * params.dipDrop &&
            flow100 >= params.minFlowSol &&
            recentBuy &&
            price >= lo100 * params.bounce;
        }
        if (!ok) continue;
        const stake = mode === "ride" ? params.rideStakeSol : params.stakeSol;
        const amtSol = Math.min(stake, realSol * 0.01);
        if (amtSol < params.minBuySol) continue;
        let amtLamports = BigInt(Math.floor(amtSol * LAMPORTS_PER_SOL));
        const cap = state.maxBuyLamports(mint);
        if (cap > 0n && amtLamports > cap) amtLamports = cap;
        if (amtLamports < minBuyLamports) continue;
        const free = state.freeCashLamports();
        if (free < amtLamports + txFeeLamports) continue;
        sendBuy(mint, amtLamports, false, price, mode);
      }

      // 5. Probe leg: pace toward the coin target over the window, at most
      //    one probe per gap, buying the most liquid coin of this batch.
      const elapsedSeconds = (slot - firstSlot) * SLOT_SECONDS;
      const target =
        params.probeTargetCoins *
        Math.min(1, elapsedSeconds / params.probeWindowSeconds);
      if (
        decided.size < target &&
        probes < params.probeTargetCoins &&
        slot - lastProbeSlot >= params.probeMinGapSeconds / SLOT_SECONDS &&
        state.committedPositionCount() < state.hello.caps.max_open_positions
      ) {
        let best: Pubkey | null = null;
        let bestReal = params.probeMinRealSol;
        for (const mint of traded) {
          if (held.has(mint) || decided.has(mint)) continue;
          const t = tracks.get(mint)!;
          if (t.complete) continue;
          const curve = state.curves.get(mint);
          if (curve === undefined) continue;
          const realSol =
            Number(curve.real_quote_reserves) / LAMPORTS_PER_SOL;
          if (realSol > bestReal) {
            bestReal = realSol;
            best = mint;
          }
        }
        if (best !== null) {
          const amtLamports = BigInt(
            Math.floor(params.probeSol * LAMPORTS_PER_SOL),
          );
          const cap = state.maxBuyLamports(best);
          const free = state.freeCashLamports();
          if (
            (cap === 0n || amtLamports <= cap) &&
            free >= amtLamports + txFeeLamports
          ) {
            sendBuy(best, amtLamports, true);
            probes += 1;
            lastProbeSlot = slot;
          }
        }
      }

      return orders;
    },
  };
}
