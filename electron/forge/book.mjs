// A bot's open positions one way are one book. Coins move together, so longs on four of them are one bet made four
// times: when the manager protects the profit on one, the others must not be left to run it back into a loss. What a
// careful trader does with such a book, on top of what the manager does with each position (sim.mjs PM):
//   share   once one of them has its profit locked, another that has itself run BOOK.beAt R may no longer lose: its
//           stop goes to its entry plus costs
//   fund    what the book has kept (its closed trades, and the profit locked on open ones) pays for the rest: a
//           position not locked may lose its share of BOOK.share of that, never less room than BOOK.room R. One that is
//           already further under is closed there
// Entries are untouched: every coin is traded as often as before, and nothing here acts until a profit is kept.
// Measured by replaying each bot's coins minute by minute over five periods (2018 to 2026), on 90 bots drawn after the
// numbers were fixed: when one coin locks or wins, another then loses more than half its risk 3 to 4 times in 100
// instead of 14, everything open together ends at a loss 8 times instead of 14, and the worst twentieth of those
// at -0.18 R instead of -0.61 R. It is not free: the average trade makes +0.039 R instead of +0.047 R (about a sixth
// of the profit), because some of the ones let go would have come back. The exam still reads each coin on its own.
// Tried and left out: closing everything with the first winner, one floor under the whole book, following Bitcoin's
// trend on the other coins, no new coin while the book is under water, running past the target. Each cost more than
// it saved, or added too little to be told from chance.
import { costR } from './sim.mjs';

export const BOOK = { room: 0.25, share: 0.75, beAt: 0.6, min: 0.05 };

const riskOf = (P) => Math.abs(P.entry - P.stop0);
/** the profit (R, after costs) a position's stop keeps; 0 when it is not locked */
const kept = (P, C) => (P.locked && riskOf(P) > 0 ? ((P.stop - P.entry) * P.dir) / riskOf(P) - costR(P.entry, riskOf(P), P.maker, C) : 0);

/**
 * What the book asks of one position after a closed minute at `px`.
 * @param P     { dir, entry, stop, stop0, maker, locked, peak, got }; got: R made by the trades closed while it was open
 * @param sibs  the bot's other open positions the same way, in the same shape
 * @returns null (nothing), { out: why } close it now, or { stop, locked } where its stop belongs
 */
export function bookRule(P, sibs, px, C) {
  const risk = riskOf(P);
  if (P.locked || !(risk > 0) || !(px > 0)) return null;
  const now = ((px - P.entry) * P.dir) / risk;
  const cost = costR(P.entry, risk, P.maker, C);
  const at = (lv) => {
    const stop = P.entry + P.dir * risk * lv;
    return (stop - P.stop) * P.dir > 0 ? { stop, locked: lv > 0 } : null;
  };
  if ((P.peak ?? 0) >= BOOK.beAt && now > cost && sibs.some((x) => x.locked)) return at(cost);
  const bank = (P.got ?? 0) + sibs.reduce((a, x) => a + kept(x, C), 0);
  if (!(bank > BOOK.min)) return null;
  const lv = -Math.max(BOOK.room, (BOOK.share * bank) / (1 + sibs.filter((x) => !x.locked).length) - cost);
  if (lv <= -1) return null;
  return now <= lv ? { out: 'risk cut' } : at(lv);
}

/** a position joins its book: what the book has made so far counts for it too */
export const joinBook = (P, sibs) => (P.got ??= sibs.reduce((a, x) => (Math.abs(x.got ?? 0) > Math.abs(a) ? x.got : a), 0));
/** a trade closed: its result goes to the positions of the book still open */
export function payBook(sibs, r) {
  if (Number.isFinite(r)) for (const x of sibs) x.got = (x.got ?? 0) + r;
}
