import type { XPost } from '../shared/xapi';
import type { Authority, LabConfig, LabDeployed, LabStatus, LabTest } from '../lab/store';
import type { ResearchResult, VariantScore } from '../lab/research';
import type { StrategySpec } from '../lab/backtest';
import type { Kline } from '../core/types';
import type { TokenInfo, WalletActivity, WalletBalances } from '../shared/solana';

/** Shapes returned by the desktop main process (electron/*.mjs). */
export interface SecretRecord {
  id: string;
  label: string;
  kind: SecretKind;
  exchange: string | null;
  meta: { fields: Record<string, string> };
  created: number;
  updated: number;
  backend: 'os' | 'local' | 'browser';
}

export type SecretKind = 'exchange' | 'solana-rpc' | 'telegram' | 'x-api' | 'api';

export interface SecretInput {
  id?: string;
  label: string;
  kind: SecretKind;
  exchange?: string | null;
  /** null removes a field; empty string keeps the stored value */
  fields: Record<string, string | null>;
}

export interface CcxtExchangeInfo {
  id: string;
  name: string;
  pro: boolean;
  credentials: string[];
}

export interface CcxtMarket {
  symbol: string;
  base: string;
  quote: string;
  type: string;
  contract: boolean;
  linear?: boolean;
  /** smallest order, in base units (when the exchange says) */
  minAmount?: number | null;
}

export interface CcxtTicker {
  symbol: string;
  last: number;
  change24hPct: number;
  volume24hUsd: number;
  high24h?: number;
  low24h?: number;
}

export type CcxtEvent =
  | { sid: string; kind: 'status'; state: 'connecting' | 'open' | 'error' | 'closed'; error?: string }
  | { sid: string; kind: 'trades'; trades: { p: number; q: number; s: 'buy' | 'sell'; t: number }[] }
  | { sid: string; kind: 'book'; bids: [number, number][]; asks: [number, number][]; t: number }
  | { sid: string; kind: 'stats'; stats: Record<string, number> };

export interface AccountSnapshot {
  /** set when (part of) this is an earlier read: when that was, and why */
  stale?: number;
  note?: string;
  exchange: string;
  balances: { currency: string; total: number; free: number | null; used: number | null }[];
  positions: { symbol: string; side: string; contracts: number; notional: number; entryPrice: number; markPrice: number; unrealizedPnl: number; leverage: number; liquidationPrice: number }[];
  openOrders: { id: string; symbol: string; side: string; type: string; price: number; amount: number; filled: number; status: string; time: number }[];
  myTrades: { id: string; symbol: string; side: string; price: number; amount: number; cost: number; fee: number | null; feeCurrency: string | null; time: number }[];
  errors: Record<string, string>;
}

export type OrderType = 'market' | 'limit' | 'stop-market' | 'stop-limit';
export type TimeInForce = 'GTC' | 'IOC' | 'FOK';

export interface OrderRequest {
  /** unified CCXT symbol, e.g. BTC/USDT or BTC/USDT:USDT */
  symbol: string;
  side: 'buy' | 'sell';
  type: OrderType;
  /** size in base units, or in quote (USD) */
  sizeMode: 'base' | 'quote';
  size: number;
  price?: number;
  triggerPrice?: number;
  reduceOnly?: boolean;
  postOnly?: boolean;
  tif?: TimeInForce;
  leverage?: number;
}

export interface OrderResult {
  id: string | null;
  status: string;
  symbol: string;
  side: 'buy' | 'sell';
  type: OrderType;
  amount: number;
  baseQty: number;
  price: number | null;
  filled: number | null;
  notionalUsd: number;
  exchange: string;
  sandbox: boolean;
}

export interface TradingLimits {
  maxOrderUsd: number;
  maxOrdersPerMinute: number;
  maxPriceDeviationPct: number;
}

export interface MarketInfo {
  exchange: string;
  exchangeId: string;
  label: string;
  sandbox: boolean;
  trading: boolean;
  symbol: string;
  base: string;
  quote: string;
  settle: string | null;
  type: string;
  contract: boolean;
  inverse: boolean;
  contractSize: number;
  minAmount: number | null;
  minCost: number | null;
  last: number;
  bid: number | null;
  ask: number | null;
  maker: number | null;
  taker: number | null;
  canLeverage: boolean;
  stops: boolean;
  freeBase: number | null;
  freeQuote: number | null;
  limits: TradingLimits;
}

export interface OrderLogRow {
  id: number;
  t: number;
  action: 'place' | 'cancel' | 'cancel-all' | 'close';
  exchange: string | null;
  sandbox: number;
  symbol: string | null;
  side: string | null;
  type: string | null;
  amount: number | null;
  price: number | null;
  trigger_price: number | null;
  notional_usd: number | null;
  status: 'placed' | 'rejected' | 'error' | 'cancelled';
  order_id: string | null;
  message: string | null;
}

/** Result of testing an exchange key (read-only; no orders). */
export interface KeyTest {
  ok: boolean;
  exchange: string;
  /** where it was tested, and how the key is saved */
  environment: 'live' | 'testnet';
  saved: 'live' | 'testnet';
  assets: number;
  futures: boolean | null;
  futuresError: string | null;
  /** Binance live keys: what the key may do */
  permissions: { reading: boolean; spotTrading: boolean; futures: boolean; withdrawals: boolean; ipRestricted: boolean } | null;
  /** the public IP the exchange sees */
  ip: string | null;
  /** exchange-specific checks (Hyperliquid: the API wallet is approved for the account) */
  checks?: { ok: boolean | null; text: string }[] | null;
}

export interface AmtParams {
  profileMinutes: number;
  valueAreaPct: number;
  binBps: number;
  sessionHours: number;
  warmupMinutes: number;
  flowSec: number;
  deltaThreshold: number;
  intensityMin: number;
  useBook: boolean;
  bookBandBps: number;
  bookImbalanceMin: number;
  maxSpreadBps: number;
  probeBins: number;
  acceptSec: number;
  rejectSec: number;
  reentrySec: number;
  style: 'scalp' | 'intraday' | 'orderflow' | 'adaptive' | 'trend';
  setups: { fade: boolean; breakout: boolean; reentry: boolean; ibBreakout: boolean; priorAccept: boolean; priorReject: boolean; absorption: boolean; continuation: boolean; sweep: boolean };
  ibMinutes: number;
  ibAcceptMin: number;
  priorAcceptMin: number;
  priorRejectMin: number;
  intradayFlowSec: number;
  intradayDelta: number;
  ibTargetX: number;
  maxTradesPerSession: number;
  flatBeforeCloseMin: number;
  trailAtR: number;
  // order-flow hybrid
  barSec: number;
  fpBinBps: number;
  imbalanceRatio: number;
  stackMin: number;
  contRetestSec: number;
  absorbSec: number;
  absorbX: number;
  absorbDelta: number;
  absorbMaxBins: number;
  absorbConfirmSec: number;
  flipSec: number;
  flipDelta: number;
  levelBins: number;
  swingBars: number;
  poolHours: number;
  roundBps: number;
  sweepMinBps: number;
  sweepMaxBps: number;
  sweepReclaimSec: number;
  sweepBurstX: number;
  sweepHoldSec: number;
  sweepQuietSec: number;
  sweepLiqShare: number;
  sweepCooloffMin: number;
  ofiSec: number;
  ofiMin: number;
  queueMin: number;
  wallX: number;
  wallMinSec: number;
  wallBandBps: number;
  ofTargetR: number;
  ofRegime: boolean;
  // trend (daily time-series momentum, spot)
  trendL1: number;
  trendL2: number;
  trendL3: number;
  volDays: number;
  /** annualised volatility to aim for, % */
  targetVol: number;
  maxExposure: number;
  /** % of the balance the target must move before it trades */
  rebalanceBand: number;
  trendShort: boolean;
  /** live trend bots sharing one account's cash: the share of the free quote currency this one sizes from */
  capitalShare: number;
  /** only trades that go with the coin's daily trend (every style but trend) */
  trendFilter: boolean;
  /** trade manager (every style but intraday; always on for adaptive) */
  manageTrades: boolean;
  steamAtR: number;
  steamMomentum: number;
  // adaptive scalper (judgement layer)
  minScore: number;
  stopNoiseX: number;
  stopCostX: number;
  maxStopNoise: number;
  stallSec: number;
  exitMomentum: number;
  extendMomentum: number;
  trailNoiseX: number;
  watchSec: number;
  benchMin: number;
  erChop: number;
  erTrend: number;
  stopBufferBins: number;
  minRR: number;
  maxHoldSec: number;
  breakevenAtR: number;
  cooldownSec: number;
  riskUsd: number;
  maxPositionUsd: number;
  maxDailyLossUsd: number;
  maxTradesPerHour: number;
  allowShort: boolean;
  /** 'fixed' risks riskUsd; 'balance' risks riskPct of the current balance (compounding) */
  sizing: 'fixed' | 'balance';
  accountUsd: number;
  riskPct: number;
  maxLeverage: number;
  dailyLossPct: number;
  maxDrawdownPct: number;
  lossStreak: number;
  pauseMin: number;
  minNotionalUsd: number;
  targetCostX: number;
  feeBps: number;
  slippageBps: number;
  /** 'maker': post-only limit entries (and patient exits) at the maker fee, market only while the trade still pays */
  orderMode: 'maker' | 'market';
  makerFeeBps: number;
  makerWaitSec: number;
  makerChaseR: number;
  exitMakerSec: number;
  /** also rest limits on breakout-type entries (by default they go at market) */
  makerInitiative: boolean;
}

/** Growth, drawdown and score for one part of a training run. */
export interface AmtTrainSegment {
  trades: number;
  wins: number;
  winRate: number | null;
  pnl: number;
  fees: number;
  growthPct: number;
  maxDrawdownPct: number;
  profitFactor: number | null;
  score: number | null;
  startBalance: number;
}

export interface AmtTrainRow {
  params: Partial<AmtParams>;
  train: AmtTrainSegment;
  test: AmtTrainSegment;
  base: boolean;
}

export interface AmtTrainResult {
  verdict: 'verified' | 'no-edge';
  params: AmtParams | null;
  best: AmtTrainRow | null;
  baseline: { train: AmtTrainSegment; test: AmtTrainSegment };
  leaders: AmtTrainRow[];
  searched: number;
  count: number;
  from: number;
  to: number;
  splitT: number;
  venue: string;
  symbol: string;
}

export interface AmtBot {
  id: string;
  name: string;
  mode: 'paper' | 'live';
  exchangeId: string;
  symbol: string;
  secretId: string | null;
  exchangeStop: boolean;
  params: AmtParams;
  updated: number;
  running: boolean;
  feed: string | null;
}

export type AmtBotInput = Omit<AmtBot, 'id' | 'updated' | 'running' | 'feed'> & { id?: string };

export interface AmtTrade {
  side: 'buy' | 'sell';
  setup: string;
  entry: number;
  exit: number;
  qty: number;
  pnl: number;
  fees: number;
  opened: number;
  closed: number;
  reason: string;
  why: string;
  /** the stop and target the trade was opened with, and its risk per unit */
  stop0?: number;
  target0?: number;
  risk?: number;
}

export interface AmtStats {
  trades: number;
  wins: number;
  losses: number;
  pnl: number;
  fees: number;
  grossWin: number;
  grossLoss: number;
  maxDrawdown: number;
  pnlToday: number;
  winRate: number | null;
  profitFactor: number | null;
}

export interface AmtSnapshot {
  id: string;
  running: boolean;
  mode: 'paper' | 'live';
  symbol: string;
  exchange: string;
  sandbox: boolean;
  feed: string;
  feedError: string | null;
  startedAt: number;
  style: AmtParams['style'];
  session: { start: number; end: number; open: number; high: number; low: number; ib: { high: number; low: number; done: boolean } | null; trades: number; value: { vah: number; val: number; poc: number } | null } | null;
  state: string;
  t: number;
  last: number;
  bin: number;
  va: { vah: number; val: number; poc: number } | null;
  prior: { vah: number; val: number; poc: number } | null;
  probe: { dir: number; extreme: number; outsideSec: number; accepted: boolean } | null;
  flow: { deltaRatio: number; intensity: number | null } | null;
  book: { imbalance: number; spreadBps: number } | null;
  position: { side: 'buy' | 'sell'; entry: number; qty: number; stop: number; target: number; setup: string; why: string; t: number; upnl: number; be: boolean } | null;
  pending: string | null;
  /** a resting post-only limit (maker execution) */
  working: { kind: 'entry' | 'exit'; side: 'buy' | 'sell'; price: number; ageSec: number } | null;
  stats: AmtStats;
  halted: string | null;
  /** balance the bot sizes from (balance sizing only) */
  balance: number | null;
  warmupSec: number;
  lastSignal: { t: number; setup: string; side: string; price: number; why: string } | null;
  lastSkip: { t: number; event: string; reason: string } | null;
  trades: AmtTrade[];
  /** [price, volume, delta] around the last price */
  profile: [number, number, number][];
  /** one-minute candles [time, open, high, low, close, volume], oldest first */
  candles?: [number, number, number, number, number, number][];
  /** order-flow hybrid read-out (orderflow style only) */
  orderflow: AmtOrderFlow | null;
  /** the adaptive scalper's state of mind (adaptive style only) */
  brain: AmtBrain | null;
  /** trend bot read-out (trend style only) */
  trend?: AmtTrend;
  /** the coin's daily trend, when the daily-trend filter is on */
  daily?: { dir: number; up: number; votes: { L: number; ret: number; vote: number }[]; missing?: boolean } | null;
}

export interface AmtTrend {
  ready: boolean;
  explain: string;
  votes: { L: number; ret: number; vote: number }[];
  vol: number | null;
  scale: number | null;
  /** target share of the balance in the coin (−1…1) */
  target: number | null;
  held: number;
  equity: number | null;
  start: number;
  cash: number | null;
  units: number | null;
  base: string;
  closeT: number | null;
  nextCheck: number;
}

export interface AmtTrendStats {
  end: number;
  totalPct: number;
  cagrPct: number;
  maxDrawdownPct: number;
  sharpe: number;
  volPct: number;
}

export interface AmtTrendBacktest {
  strategy: AmtTrendStats & { trades: number; fees: number; timeInMarket: number };
  hold: AmtTrendStats;
  years: { year: number; strategyPct: number; holdPct: number; partial?: boolean }[];
  equity: [number, number][];
  holdCurve: [number, number][];
  from: number;
  to: number;
  days: number;
  feeBps: number;
  startUsd: number;
  exchangeId: string;
  symbol: string;
}

export interface AmtBrain {
  /** typical one-minute range (price units) */
  noise: number | null;
  /** stop width in noise units — widens after noise stop-outs */
  noiseX: number;
  /** multiplies the stall time and the momentum needed to cut */
  patience: number;
  regime: { kind: 'rotation' | 'trend' | 'mixed' | 'unknown'; er: number | null; dir: number } | null;
  /** momentum −1…+1 in the open position's direction */
  momentum: number | null;
  benched: { setup: string; minutes: number; why: string }[];
  thoughts: { t: number; text: string }[];
}

export interface AmtOrderFlow {
  /** order-flow imbalance −1…+1 (null without a fresh book) */
  ofi: number | null;
  queue: number | null;
  walls: { side: 'bid' | 'ask'; price: number; q: number; ageSec: number; iceberg: boolean }[];
  /** walls pulled before price reached them, last 5 min */
  pulls: number;
  zone: { dir: number; lo: number; hi: number; touched: boolean } | null;
  sweep: { dir: number; level: number; kind: string } | null;
  absorb: { dir: number; at: number; level: string } | null;
  pools: number;
}

/** Hard limits on the swarm's live trading, kept in the main process. */
export interface SwarmLimits {
  armed: boolean;
  maxBuySol: number;
  dailySpendSol: number;
  reserveSol: number;
  slippageBps: number;
  priorityLamports: number;
  /** profits home: SOL kept in the swarm wallet, the rest sent to Phantom (0 = off) */
  sweepAboveSol: number;
}

// ---------- the crypto swarm (Hyperliquid) ----------

export type CSwarmAgent = 'scalper' | 'auction' | 'trend' | 'lab' | 'tape' | 'crowd' | 'guardian' | 'forest' | 'risk';
export interface CSwarmVote {
  bot: CSwarmAgent;
  stance: 'for' | 'against' | 'abstain' | 'veto';
  weight: number;
  why: string;
}
export interface CSwarmPosition {
  id: string;
  /** how it was entered (smarter entries): a maker fill, taken at the price, part filled */
  entryHow?: string;
  /** when Micro held the entry for better timing, and what came of it */
  heldHow?: string;
  mode: 'paper' | 'live';
  coin: string;
  symbol: string;
  /** scalper: trades from before the Scalper agent was retired */
  agent: 'scalper' | 'auction' | 'trend';
  agentName?: string;
  owner: 'engine' | 'swarm';
  side: 'buy' | 'sell';
  setup: string;
  why: string;
  entry: number;
  qty: number;
  notional: number;
  stop: number;
  target: number;
  stop0: number;
  target0: number;
  risk: number;
  riskUsd: number;
  riskPct: number;
  lev: number;
  openedAt: number;
  fees: number;
  votes: CSwarmVote[];
  summary: string;
  odds: { pWin: number; pLoss: number; expR: number; trust: number };
  mgmt: { t: number; text: string }[];
  be: boolean;
  trailed: boolean;
  equityAtEntry: number;
  potential?: number;
  price?: number | null;
  upnl?: number;
  exit?: number;
  pnl?: number;
  r?: number;
  reason?: string;
  closedAt?: number;
}
export interface CSwarmLine {
  t: number;
  agent: CSwarmAgent | 'swarm' | 'council';
  text: string;
  kind: 'info' | 'warn' | 'error' | 'propose' | 'vote' | 'trade' | 'pass' | 'win' | 'loss';
}
export interface CSwarmRisk {
  riskPct: number;
  minRiskPct: number;
  maxRiskPct: number;
  kellyShare: number;
  minTrades: number;
  maxLeverage: number;
  perCoinLeverage: number;
  maxOpen: number;
  /** at most this many positions on one side across coins that move together (0: half the slots, at least two) */
  maxLean?: number;
  leanCorr?: number;
  dailyLossPct: number;
  ddCut1: number;
  ddCut2: number;
  lossStreak: number;
  pauseMin: number;
  floorShare: number;
  lockAt: number;
  lockShare: number;
  minNotional: number;
}
export interface CSwarmConfig {
  exchangeId: string;
  coins: string[];
  agents: { auction: boolean; trend: boolean };
  paperStartUsd: number;
  feeBps: number;
  slippageBps: number;
  /** the fee for an order that rests in the book (maker) */
  makerFeeBps?: number;
  /** smarter entries: rest at the best price first, wait this long, chase no further than this */
  entry?: { maker: boolean; waitMs: number; chaseBps: number; holdSec?: number };
  risk: CSwarmRisk;
  council: Record<string, number>;
}
export interface CSwarmState {
  running: boolean;
  /** paused for new trades (open ones still managed) */
  holding?: boolean;
  mode: 'paper' | 'live';
  secretId: string | null;
  sandbox: boolean;
  cfg: CSwarmConfig;
  equity: number | null;
  book: { start: number; peak: number; floor: number; dayStart: number; streak: number; pausedUntil: number };
  open: CSwarmPosition[];
  closed: CSwarmPosition[];
  totals: { trades: number; wins: number; pnl: number };
  /** the army's lean: positions long and short now, and the most allowed on one side across coins that move together */
  lean?: { long: number; short: number; cap: number };
  byAgent: Record<'auction' | 'trend', { trades: number; wins: number; pnl: number; avgR: number | null }>;
  /** per deployed Lab strategy: what the council did with its signals, and what the blocked ones would have made (R) */
  labBook?: Record<string, LabBook>;
  /** live: where the swarm's record and the exchange's positions differ (warned, never acted on) */
  mismatch?: { key: string; text: string }[];
  coins: { coin: string; symbol: string; price: number; feed: string; feedError: string | null; funding: number | null; micro?: { ready: boolean; book: number | null; flow: number | null; spreadBps: number | null; burst: number | null; bookAgeS: number | null; tradeAgeS: number | null } | null; daily: { dir: number; up: number } | null; engines: Record<string, { state: string; warm: boolean; lastSkip: { t: number; event: string; reason: string } | null; lastSignal: { setup: string; side: string; t: number } | null }> }[];
  lines: CSwarmLine[];
  forest: { samples: number; trained: { n: number; accuracy: number | null; baseline: number | null; trainedAt: number } | null; shadowOpen: number };
}
/** The three moments of a trade, for the chart card and Telegram. */
export interface CSwarmNotify {
  kind: 'notify';
  stage: 'setup' | 'manage' | 'result';
  mode: 'paper' | 'live';
  position: CSwarmPosition;
  /** [time, open, high, low, close] */
  candles: [number, number, number, number, number][];
  timeframe: '1m' | '1h';
  va: { vah: number; val: number; poc: number } | null;
  equity: number | null;
}
export type CSwarmEvent = { kind: 'line'; line: CSwarmLine } | CSwarmNotify;

/** A pending phone verification: send exactly `sol` SOL to `address` before `until`. */
export interface PhoneProof {
  sol: string;
  address: string;
  until: number;
}

/** A confirmed swap: the real SOL and token changes (raw units) in the wallet. */
export interface SwarmFill {
  signature: string;
  via: string;
  solDelta: number | null;
  tokenDelta: string | null;
  decimals: number | null;
  /** a sell that emptied the coin: SOL of token-account rent reclaimed by closing it */
  rentBack?: number;
}

export interface AmtEvent {
  id: string;
  t: number;
  kind: 'started' | 'stopped' | 'entry' | 'exit' | 'skip' | 'info' | 'warn' | 'error' | 'think' | 'trade' | 'story';
  text: string;
  data?: { story?: 'watch' | 'pass' | 'entry' | 'manage' | 'exit' | 'stopped'; outcome?: 'profit' | 'even' | 'loss'; trade?: AmtTrade } & Record<string, unknown>;
}

export interface AmtBacktest {
  /** whether the daily-trend filter ran ('unavailable' when daily candles could not load) */
  dailyTrend?: 'on' | 'off' | 'unavailable';
  stats: AmtStats;
  trades: AmtTrade[];
  equity: [number, number][];
  from: number | null;
  to: number | null;
  count: number;
  bin: number;
}

export interface DbInfo {
  file: string;
  size: number;
  trades: number;
  secrets: number;
  wallets: number;
  retentionDays: number;
}

export interface WalletRecord {
  address: string;
  chain: string;
  label: string | null;
  verified: number;
  connected_at: number;
}

export interface HftTrade {
  t0: number;
  t1: number;
  dir: number;
  entry: number;
  exit: number;
  gross: number;
  net: number;
  why: string;
  makerIn: boolean;
  makerOut: boolean;
  /** a live trade (real orders), and its entry's slippage in bps */
  live?: boolean;
  slip?: number;
}
export interface HftLife {
  trades: number;
  wins: number;
  losses: number;
  winRate: number;
  netBps: number;
  avgNet: number;
  pf: number;
  t: number;
  perDay: number;
  days: number;
}
/** what a deployed strategy's charts show */
export interface HftChart {
  id: string;
  coin: string;
  from: number;
  now: number;
  prices: [number, number][];
  /** candles: [start, open, high, low, close], `barMs` apart */
  bars?: [number, number, number, number, number][];
  barMs?: number;
  trades: { t0: number; t1: number; dir: number; entry: number; exit: number; net: number; why: string; r?: number; /** the R:R it was planned at */ rr?: number | null; peak?: number }[];
  pos: { dir: number; entry: number; at: number; maker: boolean; stop?: number; /** the stop it opened with (1 R) */ stop0?: number; target?: number; /** its stop is locking profit */ locked?: boolean; /** its best run (R) */ peak?: number; /** the trend it was taken with, as its manager reads it (electron/forge/gauge.mjs), and the signs against it */ gauge?: { trend: 'with' | 'weak' | 'gone'; signs: string[] } | null; /** the real position on the exchange, and its dollars at risk */ live?: boolean; riskUsd?: number } | null;
  rest: { dir: number; px: number }[];
  curve: [number, number][];
  life: HftLife & { sumR?: number; avgR?: number; /** the R:R its trades were planned at, on average */ avgRR?: number | null };
  /** the candles' timeframe in minutes (0: sized to the window) and the one the bot trades on */
  tf?: number;
  botTf?: number | null;
  orderUsd: number;
  /** 'live': a price a second from the feed; 'minute': 1-minute prices while the feed is not arriving */
  source?: 'live' | 'minute';
  feed?: { state: string; error: string | null };
  /** ms to the forming candle's close (a timeframe), and since the feed's last print */
  left?: number;
  tickAge?: number | null;
  /** results in R (the Forge: a trade's result over the risk its stop set) rather than in basis points */
  unit?: 'R' | 'bps';
  riskUsd?: number;
  /** the Forge: the coins the bot trades (the chart shows one) */
  coins?: string[];
}

/** the Bot Forge (electron/forge) */
export interface ForgeStats {
  trades: number;
  avgR: number | null;
  winRate: number | null;
  pf: number | null;
  t: number | null;
  perDay: number | null;
  maxDD: number | null;
  sumR: number | null;
  holdMin: number | null;
}
/** a pattern's record under one condition; v: enough evidence to call it, or 'few' trades */
export interface ForgeWhen {
  kind: "momentum" | "week" | "session" | "day" | "side" | "coin";
  id: string;
  n: number;
  avgR: number;
  win: number;
  v: "win" | "lose" | "even" | "few";
}
/** a bot's proof: the exam on six unseen months, then the days on paper (electron/forge/exam.mjs) */
export interface ForgeExam {
  /** none: not examined yet (share: how much of the history it needs is here); thin: too few trades to tell */
  state: "none" | "passed" | "failed" | "thin";
  share: number;
  ready: boolean;
  trades?: number;
  avgR?: number;
  winRate?: number;
  pf?: number;
  /** months in profit, of */
  up?: number;
  of?: number;
  /** the same months traded one position at a time over all its coins, as it trades now */
  one?: { n: number; avgR: number | null };
  /** how its losing trades were lost, over n trades of the last 240 days */
  mistakes?: { id: "straight" | "gave" | "stalled"; n: number; share: number; sumR: number }[];
  n?: number;
  at?: number;
  days: number;
  paper: number;
  need: { days: number; most: number; trades: number };
}
/** how a bot's pattern repeats and resolves (patterns.mjs cardOf) */
export interface ForgePattern {
  /** independent instances, per week, share of weeks it showed up in */
  n: number;
  perWeek: number | null;
  weeks: number | null;
  coins: Record<string, number>;
  long: number | null;
  /** share of instances whose entry filled */
  fill: number | null;
  /** [R, share that reached it before the stop] */
  hit: [number, number | null][];
  /** run in its favour before the stop (R): quartiles */
  mfe: (number | null)[];
  /** depth against it before reaching 1 R, median and 80th percentile (R) */
  mae1: number | null;
  mae1hi: number | null;
  /** minutes to 1 R (median) */
  to1: number | null;
  /** every instance traded with the fitted execution */
  exp: { n: number; avgR: number | null; winRate: number | null; t: number | null };
  months: { up: number; of: number };
  /** when it wins, loses or breaks even: every instance, before the momentum rule picks */
  when?: ForgeWhen[];
  repeat?: { is: number; oos: number };
  oosEdge?: number | null;
  oosN?: number;
  oosHit?: [number, number | null][] | null;
}
export interface ForgeReport {
  is: ForgeStats | null;
  oos: ForgeStats | null;
  all: ForgeStats | null;
  thirds?: number[];
  mcDD?: number;
  costs?: { avgR: number; sumR: number } | null;
  /** how many of 100 random bots (same coins, hold and trade count) it beat */
  random?: number | null;
  /** how many of its neighbours stayed in profit (bracket neighbours for a pattern-fitted bot, else 6 nudged genes) */
  nudge?: number | null;
  nudgeOf?: number | null;
  /** the pattern lab's statistics (training window; repeat and held-out figures once it got that far) */
  pattern?: ForgePattern | null;
  plateau?: number | null;
  wf?: { folds: number; oosAvgR: number; wfe: number } | null;
  pbo?: number | null;
  dsr?: number | null;
  neighbours?: (number | null)[];
}
export interface ForgeLife {
  trades: number;
  wins: number;
  losses: number;
  winRate: number;
  sumR: number;
  avgR: number;
  netBps: number;
  avgNet: number;
  pf: number;
  t: number;
  perDay: number;
  days: number;
}
export interface ForgeBot {
  id: string;
  name: string;
  model: string;
  modelName: string;
  style: 'scalp' | 'intraday';
  coins: string[];
  /** the timeframe it trades on (minutes) */
  tf?: number | null;
  words: string;
  source: string;
  stage: string;
  stageNow: string | null;
  test: ForgeReport | null;
  testNow: ForgeReport | null;
  /** the pattern's statistics as of its latest re-fit or test */
  pattern?: ForgePattern | null;
  exam?: ForgeExam | null;
  final?: ForgeFinal;
  at: number;
  by: 'auto' | 'you';
  mode: 'paper' | 'live';
  on: boolean;
  pinned: boolean;
  /** a live bot armed by you: only armed bots send real orders */
  armed?: boolean;
  life: ForgeLife;
  live: (ForgeLife & { usd: number }) | null;
  trial: { state: 'trial' | 'full' | 'paused'; n: number; at: number } | null;
  /** what it may risk on a live trade, $: your 1 R times the share its record has earned */
  riskUsd?: number;
  /** its live trades' real cost against the test's, bps of the price (n: trades measured) */
  cost?: { n: number; real: number | null; assumed: number | null; sent: number; missed: number } | null;
  confirmed: boolean;
  gaps: string[];
  params: { at: number; why: string; from: string }[];
  lastRetune: { at: number; changed: boolean; passes?: boolean } | null;
  /** the learning cycle: reviewing its losses, re-optimising, or on probation after either */
  cycle?: { state: 'learning' | 'reopt' | 'probation'; why: string; how: string; since: number; need: number; avgR: number | null } | null;
  /** what it learned from its losing trades */
  lessons?: { at: number; words: string }[];
  /** pinned, yours or live, and no longer passing re-optimisation: kept, with this warning */
  failedOpt?: { at: number; why: string } | null;
  /** its open position (r: where it stands in R; locked: its stop is in profit) */
  openOn: { coin: string; dir: number; r?: number | null; locked?: boolean }[];
  resting: string[];
  score: number;
  g: Record<string, number | string | boolean>;
}
export interface ForgeCand {
  id: string;
  name: string;
  model: string;
  modelName: string;
  style: 'scalp' | 'intraday';
  stage: string;
  test: ForgeReport | null;
  found: number;
  words: string;
  score: number;
  onPaper: boolean;
  /** when it was dropped for failing re-optimisation (it waits until bred again) */
  dropped?: number | null;
  coins: string[];
}
export interface ForgeGate {
  riskUsd: number;
  maxUsd: number;
  maxOpen: number;
  dayLossUsd: number;
  postOnly: boolean;
  /** the most risk open one way (all longs, or all shorts), in R; 0: off */
  sideR: number;
}
export interface ForgeCfg {
  on: boolean;
  breed: boolean;
  pace: 'gentle' | 'balanced' | 'full';
  styles: ('scalp' | 'intraday')[];
  basket: { scalp: string[]; intraday: string[] };
  days: number;
  paperN: number;
  /** charts shown: the strongest on paper */
  chartsN?: number;
  autoPaper: boolean;
  perModel: number;
  gate: ForgeGate;
  daily: boolean;
  dailyHour: number;
}
export interface ForgeIsland {
  model: string;
  tried: number;
  passed: number;
  best: number | null;
}
export interface ForgeView {
  cfg: ForgeCfg;
  armed: boolean;
  hasKey: boolean;
  deployed: ForgeBot[];
  cands: ForgeCand[];
  breeder: {
    on: boolean;
    note: string;
    pace: string;
    paused: string | null;
    heap: { used?: number; total?: number; limit?: number } | null;
    stats: { gens: number; tested: number; found: number; lastGen?: { style: string; gen: number; ms: number; at: number; coins: string[] } };
    islands: { scalp: ForgeIsland[]; intraday: ForgeIsland[] };
  };
  feeds: Record<string, { state: string; error: string | null; last: number; lastT: number }>;
  history: { busy: boolean; coins: Record<string, { state: string; rows: number; error: string | null; at: number; first?: number; last?: number }>; exam?: number };
  /** the economic calendar behind the news filter (electron/forge/news.mjs) */
  news?: { events: number; fomc: number; since: number | null; weeks: number; ffEvents: number; next: { t: number; title: string; ccy: string } | null; ffAt: number | null; fomcAt: number | null; error: string | null };
  /** how the accounts on Binance's perpetuals lean, against their own thirty days (crowd.mjs) */
  crowd?: { on: boolean; coins: Record<string, { ratio: number; lean: number }>; error: string };
  live: { open: { id: string; name: string; coin: string; dir: number; state: string; entry: number; stop: number; target: number; size: number; riskUsd: number; at: number; error: string | null }[]; day: { day: string; lossUsd: number; trades: number; usd: number } };
  notes: { at: number; text: string; level: string }[];
  stages: { id: string; word: string }[];
  models: { id: string; name: string; title: string; school?: string; source: string }[];
  confirm: { scalp: { trades: number; hours: number }; intraday: { trades: number; hours: number }; pf: number; t: number; steps: [number, number][]; keep: number; stage: string };
  minTrades: { scalp: number; intraday: number };
  /** the Optimisation desk (electron/forge/forge.mjs optView) */
  opt?: ForgeOpt;
}
/** a backtest's numbers on the Optimisation desk */
export interface ForgeOptStats {
  trades: number;
  winRate?: number;
  avgR: number;
  sumR?: number;
  pf: number;
  t: number;
  maxDD?: number;
  perDay?: number;
}
/** one optimisation: what was asked, why, and what came out */
export interface ForgeOptRun {
  at: number;
  id: string;
  name: string;
  ms: number | null;
  kind: 'retune' | 'lesson' | 'learn' | 'retest' | 'final';
  why: string;
  outcome: string;
  passes?: boolean;
  changed?: boolean;
  changes?: string;
  note?: string;
  before?: { rec: number; all: number } | null;
  after?: { rec: number; all: number } | null;
  stats?: ForgeOptStats | null;
  held?: ForgeOptStats | null;
  curve?: [number, number][];
  window?: { from: number; split: number; to: number } | null;
  report?: ForgeOptReport | null;
}
/** one test of the optimisation pipeline (electron/forge/optimise.mjs) */
export interface ForgeOptCheck {
  k: string;
  label: string;
  v: string;
  need: string;
  ok: boolean;
  hard?: boolean;
  /** the test does not apply (e.g. unseen coins with under three coins) and is not counted */
  na?: boolean;
}
/** the final check before live (electron/forge/final.mjs): entry a bar late, jitter, price noise, permutation */
export interface ForgeFinal {
  state: 'none' | 'queued' | 'running' | 'passed' | 'failed' | 'error';
  at?: number;
  done?: number;
  of?: number;
  phase?: string;
  why?: string;
  result?: { pass: boolean; why: string; tests: ForgeOptCheck[]; p: number | null; real: number | null; base: { avgR: number | null; trades: number }; ms: number };
}
/** one side of the champion-vs-challenger comparison */
export interface ForgeOptSide {
  pass: boolean;
  soft: number;
  softOf?: number;
  softNeed?: number;
  checks: ForgeOptCheck[];
  fit: { trades: number; avgR: number | null; t: number | null; pf: number | null };
  box: { trades: number; avgR: number | null; t: number | null; pf: number | null };
  cost: number | null;
  boot: number | null;
  dsr: number | null;
  live: boolean;
  haircut: number | null;
  minTRL: number | null;
  have: number;
  mcDD: number | null;
}
/** what the optimisation pipeline found */
export interface ForgeOptReport {
  grade: 'A' | 'B' | 'F';
  live?: boolean;
  soft?: number;
  softOf?: number;
  softNeed?: number;
  decision: string;
  cpcv?: { splits: number; done: number; fitted: number; up: number; median: number | null; paths: { sumR: number | null; trades: number }[] };
  unseen?: { tested: number; up: number; coins: { coin: string; fitted: boolean; trades: number; sumR: number; avgR?: number | null }[] } | null;
  locked?: boolean;
  held?: string[];
  embargoMin?: number;
  lockboxFrom?: number;
  wf?: {
    used: number;
    up: number;
    wfe: number | null;
    oosSumR: number | null;
    oosTrades: number;
    oosAvgR: number | null;
    oosT: number | null;
    oneFold: number | null;
    folds: { from: number; to: number; fitted: boolean; isAvg: number | null; isN: number; oosAvg: number | null; oosN: number; oosSum: number | null }[];
  };
  pbo?: number | null;
  tried?: number;
  trials?: number;
  nEff?: number;
  rho?: number | null;
  tNeed?: number | null;
  champion?: ForgeOptSide | null;
  challenger?: ForgeOptSide | null;
}
/** a bot that passed its optimisation: the decision is yours */
export interface ForgeOptReady {
  id: string;
  name: string;
  model: string;
  style: string;
  coins: string[];
  words: string;
  confirmed: boolean;
  gaps: string[];
  pinned: boolean;
  test: ForgeReport | null;
  stage: string;
  opt: ForgeOptRun | null;
  final?: ForgeFinal;
  paper: ForgeLife & { sumR: number; curve: [number, number][] };
  params: { at: number; why: string; from: string }[];
  cycle: string;
  score: number;
}
export interface ForgeOpt {
  job: { id: string; name: string; type: string; why: string; at: number; step: string | null; steps: [string, number][] } | null;
  queue: { id: string; name: string; why: string; dueAt: number; dueIn: number; urgent: boolean }[];
  log: ForgeOptRun[];
  ready: ForgeOptReady[];
  riskUsd: number;
  day: { runs: number; passed: number; changed: number; failed: number; dropped: number };
  worker: boolean;
  paused: string | null;
  live: number;
}
/** one scheduled release in the economic calendar (electron/forge/news.mjs) */
export interface CalendarEvent {
  t: number;
  ccy: string;
  impact: string;
  title: string;
  /** 'ff' ForexFactory, 'fed' the Federal Reserve's FOMC calendar */
  src: string;
  fc?: string;
  prev?: string;
  /** the news-filter levels it counts at: 'fomc', 'high', 'major' */
  levels: string[];
}
export interface CalendarView {
  now: number;
  file: string;
  size: number;
  status: NonNullable<ForgeView['news']>;
  cover: [number, number][];
  sources: { id: string; name: string; url: string; every: number; at: number | null; events: number; what: string }[];
  events: CalendarEvent[];
}
/** the memory gauge (electron/memGov.mjs) */
export interface MemState {
  free: number;
  total: number;
  level: 'plenty' | 'snug' | 'tight' | 'critical';
  why: string;
  forge: { state: string };
  parts: { id: string; bytes: number }[];
}


export interface NovusApi {
  desktop: true;
  app: { info(): Promise<{ version: string; platform: string; userData: string; db: DbInfo; vaultBackend: string; retentionDays: number; safeMode?: boolean }>; openExternal(url: string): Promise<void>; locked(): Promise<boolean>; unlock(code: string): Promise<boolean>; seal(): Promise<boolean>; changeKey(current: string, next: string): Promise<boolean>; leaveSafeMode(): Promise<void>; fullscreen(on?: boolean): Promise<boolean>; isFullscreen(): Promise<boolean>; onFullscreen(fn: (on: boolean) => void): () => void; status(): Promise<{ locked: boolean; sealedAt: number | null; botsRunning: number; botsLive: number }>; restart(): Promise<boolean>; autoStart(on?: boolean): Promise<{ on: boolean; supported: boolean; packaged: boolean }>; onSealed(fn: (reason: string) => void): () => void; stayAwake?(on?: boolean): Promise<boolean>; onAwake?(fn: (on: boolean) => void): () => void };
  net: { fetchJson<T = any>(url: string, init?: { method?: string; headers?: Record<string, string>; body?: string }): Promise<T> };
  vault: {
    list(): Promise<SecretRecord[]>;
    save(rec: SecretInput): Promise<string>;
    remove(id: string): Promise<void>;
    copy(id: string, field: string): Promise<boolean>;
    test(id: string, opts?: { env?: 'live' | 'testnet' }): Promise<KeyTest>;
  };
  ccxt: {
    exchanges(): Promise<CcxtExchangeInfo[]>;
    markets(id: string): Promise<CcxtMarket[]>;
    ohlcv(id: string, symbol: string, tf: string, limit: number): Promise<Kline[]>;
    tickers(id: string): Promise<CcxtTicker[]>;
    ticker(id: string, symbol: string): Promise<CcxtTicker>;
    account(secretId: string, symbol?: string): Promise<AccountSnapshot>;
    /** the last good read, at once (null: none yet) */
    accountNow?(secretId: string, symbol?: string): Promise<AccountSnapshot | null>;
    subscribe(sid: string, id: string, symbol: string): Promise<boolean>;
    unsubscribe(sid: string): Promise<void>;
    onEvent(fn: (e: CcxtEvent) => void): () => void;
  };
  trade: {
    marketInfo(secretId: string, symbol: string): Promise<MarketInfo>;
    place(secretId: string, req: OrderRequest): Promise<OrderResult>;
    cancel(secretId: string, orderId: string, symbol: string): Promise<boolean>;
    cancelAll(secretId: string, symbol?: string): Promise<number>;
    close(secretId: string, symbol: string, side?: string): Promise<{ id: string | null; side: string; amount: number }>;
    limits(): Promise<TradingLimits>;
    setLimits(l: Partial<TradingLimits>): Promise<TradingLimits>;
    log(limit?: number): Promise<OrderLogRow[]>;
  };
  amt: {
    list(): Promise<AmtBot[]>;
    defaults(): Promise<AmtParams>;
    presets(): Promise<Record<'scalp' | 'intraday' | 'growth' | 'orderflow' | 'adaptive' | 'trend', AmtParams>>;
    save(cfg: AmtBotInput): Promise<string>;
    remove(id: string): Promise<void>;
    start(id: string): Promise<boolean>;
    stop(id: string, flatten?: boolean): Promise<boolean>;
    stopAll(): Promise<number>;
    snapshot(id: string): Promise<AmtSnapshot | null>;
    events(id: string): Promise<AmtEvent[]>;
    backtest(params: AmtParams, venue: string, symbol: string, from?: number): Promise<AmtBacktest>;
    train(params: AmtParams, venue: string, symbol: string, opts?: { days?: number; n?: number }): Promise<AmtTrainResult>;
    trendBacktest(params: AmtParams, exchangeId: string, symbol: string, fromYear: number): Promise<AmtTrendBacktest>;
    onTrain(fn: (m: { progress: number }) => void): () => void;
    onStatus(fn: (s: AmtSnapshot) => void): () => void;
    onEvent(fn: (e: AmtEvent) => void): () => void;
  };
  calendar: {
    view(): Promise<CalendarView>;
    /** read the sources now (at most once every five minutes each) */
    refresh(): Promise<CalendarView>;
    openFolder(): Promise<string>;
    onChanged(fn: (s: NonNullable<ForgeView['news']>) => void): () => void;
  };
  db: {
    info(): Promise<DbInfo>;
    record(venue: string, symbol: string, rows: { p: number; q: number; s: 'buy' | 'sell'; t: number }[]): Promise<number>;
    /** a market's recorded trades as typed columns (time, price, qty, side: 1 = buy), read off the main thread */
    query(venue: string, symbol: string, from: number, to: number): Promise<TradeColumns>;
    stats(): Promise<{ venue: string; symbol: string; n: number; first: number; last: number }[]>;
    prune(days?: number): Promise<number>;
    deleteInstrument(venue: string, symbol: string): Promise<number>;
    vacuum(): Promise<void>;
    setRetention(days: number): Promise<void>;
    exportCsv(venue: string, symbol: string): Promise<{ path: string; rows: number } | null>;
  };
  screens: {
    state(): Promise<ScreensState>;
    /** pop a panel out into its own window (on a screen, or beside the terminal); its window id */
    popout(panel: string, title: string, config: Record<string, unknown>, displayId?: number | null): Promise<number>;
    move(id: number, displayId: number, mode?: 'fill' | 'full' | 'float'): Promise<boolean>;
    /** tile a window ('self': this one) on its screen — a half, quarter or third of the whole screen — or 'full' (toggle full screen) */
    tile?(id: number | 'self', cell: TileCell): Promise<boolean>;
    /** every popped-out window on a screen ('self': this window's), side by side or in a grid */
    arrange?(displayId: number | 'self'): Promise<number>;
    /** minimise this window */
    minimize?(): Promise<void>;
    focus(id: number): Promise<boolean>;
    close(id: number): Promise<boolean>;
    /** this window's id */
    self(): Promise<number | null>;
    onChanged(fn: (s: ScreensState) => void): () => void;
    /** from a popped-out window: close it and open the panel back in the terminal */
    dock(panel: string, title: string, config: Record<string, unknown>): Promise<boolean>;
    /** the main window: a popped-out panel is coming back */
    onDock?(fn: (d: { panel: string; title: string; config: Record<string, unknown> }) => void): () => void;
    /** from a popped-out window: the order-book history the terminal has recorded (null when it cannot be had) */
    heatHistory?(): Promise<unknown>;
    /** the main window: a popped-out window asks for that history */
    onHeatAsk?(fn: (id: number) => void): () => void;
    heatReply?(id: number, data: unknown): void;
  };
  /** the Live desk: the exchange key the Forge trades live with */
  live?: { key(): Promise<string | null>; setKey(id: string | null): Promise<string | null> };
  /** the Bot Forge: ICT, SMC, CRT and Quarterly Theory bots bred, trained on paper on Hyperliquid, live when you say */
  forge?: {
    state(): Promise<ForgeView | null>;
    config(patch: Partial<Omit<ForgeCfg, 'gate' | 'basket'>> & { gate?: Partial<ForgeGate>; basket?: Partial<ForgeCfg['basket']> }): Promise<ForgeCfg>;
    deploy(id: string): Promise<ForgeView>;
    undeploy(id: string): Promise<ForgeView>;
    toggle(id: string, on: boolean): Promise<void>;
    pin(id: string, on: boolean): Promise<void>;
    mode(id: string, mode: 'paper' | 'live'): Promise<void>;
    arm(on: boolean): Promise<void>;
    /** arm or disarm one live bot (only armed bots send real orders) */
    armBot?(id: string, on: boolean): Promise<void>;
    kill(): Promise<number>;
    chart(id: string, minutes?: number, coin?: string, tf?: number): Promise<HftChart>;
    /** every fed coin's price now */
    prices?(): Promise<Record<string, number>>;
    /** the Optimisation desk: rejected — off the desk, not loaded again unless bred again */
    reject?(id: string): Promise<ForgeView>;
    /** the Optimisation desk: re-fit this bot next */
    reopt?(id: string): Promise<void>;
    onChanged(fn: (e: { what: string }) => void): () => void;
    onNote(fn: (e: { at: number; text: string; level: string }) => void): () => void;
  };
  /** the memory gauge */
  mem?: { state(): Promise<MemState> };
  lab: {
    state(): Promise<LabStatus>;
    result(): Promise<ResearchResult | null>;
    config(patch: Partial<LabConfig>): Promise<LabConfig>;
    run(patch?: Partial<LabConfig>): Promise<LabStatus['last']>;
    cancel(): Promise<void>;
    test(spec: StrategySpec, patch?: Partial<LabConfig>): Promise<LabTest>;
    /** the optimizer: versions of a strategy measured inside the training years (never on the unseen data) */
    optimize?(specs: { id: string; spec: StrategySpec }[], patch?: Partial<LabConfig>): Promise<VariantScore[]>;
    /** candles from the Lab's history cache (topped up from the exchange): up to three years */
    bars?(coin: string, tf: '1m' | '5m' | '15m' | '1h' | '4h' | '1d', years: number): Promise<{ bars: { time: number; open: number; high: number; low: number; close: number; volume: number }[]; source: string }>;
    deploy(args: { rank?: number; spec?: StrategySpec; tfH?: number; stats?: LabDeployed['stats']; authority?: Authority }, targets?: { crypto: boolean; meme: boolean }, coins?: string[]): Promise<string>;
    undeploy(id: string): Promise<void>;
    toggle(id: string, on: boolean): Promise<void>;
    /** who decides its trades: the council, or the strategy as tested (only Guardian and Risk can stop it) */
    authority(id: string, a: Authority): Promise<void>;
    onState(fn: (s: LabStatus) => void): () => void;
    onEvent(fn: (e: { kind: string; at?: number; id?: string; name?: string }) => void): () => void;
  };
  cswarm: {
    state(): Promise<CSwarmState>;
    start(): Promise<boolean>;
    stop(flatten?: boolean): Promise<boolean>;
    /** pause (true) or resume (false) new trades */
    hold(on: boolean): Promise<boolean>;
    config(patch: Partial<Omit<CSwarmConfig, 'risk' | 'agents'>> & { risk?: Partial<CSwarmRisk>; agents?: Partial<CSwarmConfig['agents']> }): Promise<CSwarmConfig>;
    mode(mode: 'paper' | 'live', secretId?: string | null): Promise<'paper' | 'live'>;
    resetPaper(): Promise<void>;
    onState(fn: (s: CSwarmState) => void): () => void;
    onEvent(fn: (e: CSwarmEvent) => void): () => void;
  };
  swarm: {
    wallet(): Promise<{ address: string; limits: SwarmLimits; spentToday: number; home: string | null } | null>;
    create(): Promise<string>;
    importKey(secret: string): Promise<string>;
    exportKey(): Promise<boolean>;
    remove(): Promise<boolean>;
    setLimits(p: Partial<SwarmLimits>): Promise<SwarmLimits>;
    /** the owner's verified Phantom wallet as home (null to clear) */
    setHome(address: string | null): Promise<string | null>;
    /** verify Phantom from the phone: it sends exactly `sol` to the swarm wallet (asks to confirm here) */
    verifyPhone(rpcSecretId?: string): Promise<PhoneProof | null>;
    verifyCancel(): Promise<boolean>;
    verifyState(): Promise<PhoneProof | null>;
    onVerified(fn: (r: { address?: string; expired?: boolean; refused?: string }) => void): () => void;
    withdraw(sol: number | 'all', rpcSecretId?: string): Promise<(SwarmFill & { sol: number }) | null>;
    sweep(rpcSecretId?: string): Promise<(SwarmFill & { sol: number }) | null>;
    balance(rpcSecretId?: string): Promise<{ sol: number; spentToday: number; limits: SwarmLimits }>;
    buy(mint: string, sol: number, rpcSecretId?: string): Promise<SwarmFill>;
    sell(mint: string, raw: string, rpcSecretId?: string): Promise<SwarmFill>;
    notify(id: string, html: string): Promise<void>;
    notifyPhoto(id: string, png: Uint8Array, caption: string): Promise<void>;
    fetchImage(url: string): Promise<string>;
  };
  solana: {
    /** read-only JSON-RPC (getAccountInfo, getTokenLargestAccounts, getMultipleAccounts, …) */
    rpc(method: string, params: unknown[], rpcSecretId?: string): Promise<any>;
  };
  wallet: {
    connectPhantom(): Promise<{ address: string; verified: boolean }>;
    watch(address: string): Promise<boolean>;
    list(): Promise<WalletRecord[]>;
    remove(address: string): Promise<void>;
    balances(address: string, rpcSecretId?: string): Promise<WalletBalances>;
    tokenInfo(mints: string[]): Promise<TokenInfo>;
    activity(address: string, rpcSecretId?: string): Promise<WalletActivity[]>;
  };
  /** X (Twitter) recent search, with the X API key in the vault */
  x: { search(id: string, query: string, max: number): Promise<XPost[]> };
  telegram: {
    me(id: string): Promise<{ username: string; name: string }>;
    detect(id: string): Promise<{ id: string; title: string }>;
    send(id: string, html: string): Promise<void>;
    sendPhoto(id: string, png: Uint8Array, caption: string): Promise<void>;
    /** start answering commands for this bot key, or stop with null */
    commands(id: string | null): Promise<boolean>;
    setStatus(snap: { price: string; status: string }): Promise<void>;
  };
  care: {
    status(): Promise<CareStatus>;
    config(patch: Partial<CareConfig>): Promise<CareStatus>;
    /** the bot chosen on the Telegram panel: the background engine sends with it too */
    bot?(id: string | null): Promise<CareStatus>;
    sendNow(kind: 'daily' | 'weekly'): Promise<boolean>;
    health(): Promise<StrategyHealth[]>;
    costs(): Promise<{ measured: Record<string, MeasuredCosts>; forTests: TestCosts }>;
  };
  journal: {
    list(q?: { from?: number; to?: number; mode?: 'live' | 'paper'; source?: JournalRow['source']; strategy?: string; limit?: number }): Promise<JournalRow[]>;
    note(id: string, note: string): Promise<void>;
    taxYears(): Promise<number[]>;
    exportCsv(): Promise<string | null>;
    tax(year: number): Promise<{ path: string; trades: number; totals: { gainsZar: number; lossesZar: number; feesZar: number; netZar: number }; missingRates: number; fxError: string } | null>;
    /** the /journal picture (PNG, base64) and its caption, for a state of its buttons ("jn:7d:live:0") */
    card?(state?: string): Promise<{ caption: string; png: string | null }>;
  };
  backup: {
    create(password: string, storage: Record<string, string>): Promise<{ path: string; summary: { keys: number; trades: number; strategies: number; settings: number } } | null>;
    restore(password: string): Promise<{ storage: Record<string, string>; keys: number; trades: number } | null>;
  };
}

/** while you are away: the daily message, warnings and the weekly report (electron/care) */
export interface CareConfig {
  secretId: string;
  daily: boolean;
  dailyHour: number;
  weekly: boolean;
  /** 0 = Sunday */
  weekday: number;
  weeklyHour: number;
  warnings: boolean;
  health: boolean;
  /** offer ready teams on the phone, with Deploy buttons */
  offers: boolean;
  /** after a restart, say on Telegram that Novus Ordo waits for the ledger key */
  wakeNotice: boolean;
}
/** did the Telegram messages arrive (electron/care/delivery.mjs) */
export interface TgDelivery {
  lastOkAt: number;
  lastOkWhat: string;
  lastFailAt: number;
  lastFailWhat: string;
  /** the last failure, in plain words */
  lastWhy: string;
  failsInRow: number;
  /** two or more failures in a row since the last message that arrived */
  failing: boolean;
  recent: { t: number; ok: boolean; what: string; why?: string }[];
}

export interface CareStatus {
  delivery?: TgDelivery | null;
  cfg: CareConfig;
  running: boolean;
  lastDaily: string;
  lastWeekly: string;
  sentAt: number | null;
  nextDaily: number;
  problems: { key: string; text: string }[];
}
export interface StrategyHealth {
  id: string;
  name: string;
  on: boolean;
  deployedAt: number | null;
  status: 'early' | 'ok' | 'behind' | 'stopped' | 'quiet';
  words: string;
  trades: number;
  wins: number;
  winRate: number | null;
  avgR: number | null;
  totalR: number;
  pnl: number;
  ddR: number;
  tested: { winRate: number | null; avgR: number | null; sharpe: number | null; perYear: number | null };
  blocked: { n: number; shadowN: number; shadowR: number } | null;
  lastAt: number | null;
}
export interface MeasuredCosts {
  n: number;
  slips: number;
  slipBps: number | null;
  slipAvgBps: number | null;
  feeBps: number | null;
  feeTrades: number;
  roundTripBps: number | null;
}
export interface TestCosts {
  feeBps: number;
  slipBps: number;
  measured: boolean;
  n: number;
  venue: string | null;
  why: string;
}
export interface JournalRow {
  id: string;
  source: 'swarm' | 'lab' | 'bot' | 'lane';
  who: string | null;
  strategy_id: string | null;
  mode: 'live' | 'paper';
  venue: string | null;
  symbol: string | null;
  coin: string | null;
  quote: string | null;
  side: 'buy' | 'sell';
  qty: number | null;
  entry: number | null;
  exit: number | null;
  ask_entry: number | null;
  ask_exit: number | null;
  fees: number;
  fee_real: number;
  fills_real: number;
  pnl: number;
  r: number | null;
  risk_usd: number | null;
  opened: number | null;
  closed: number;
  reason: string | null;
  why: string | null;
  detail: string | null;
  note: string | null;
}

/** Present only inside the Electron desktop app. */
export interface ScreenRect {
  x: number;
  y: number;
  width: number;
  height: number;
}
/** where a tile sits: halves, quarters, thirds of the whole screen, or full screen */
export type TileCell = 'full' | 'left' | 'right' | 'top' | 'bottom' | 'tl' | 'tr' | 'bl' | 'br' | 'l3' | 'm3' | 'r3';

export interface ScreensState {
  displays: { id: number; label: string; primary: boolean; internal: boolean; bounds: ScreenRect; workArea: ScreenRect; scale: number }[];
  windows: { id: number; kind: 'main' | 'panel'; title: string; panel: string | null; displayId: number; bounds: ScreenRect; maximized: boolean; fullScreen: boolean; visible: boolean; tiled?: string | null }[];
}

export const desktop: NovusApi | undefined = typeof window !== 'undefined' ? (window as unknown as { novus?: NovusApi }).novus : undefined;
export const isDesktop = Boolean(desktop);

export class DesktopOnlyError extends Error {
  constructor(feature: string) {
    super(`${feature} runs in the Novus Ordo desktop app (browsers block exchange APIs and local databases).`);
  }
}

export interface LabBook {
  signals: number;
  blocked: number;
  /** who blocked: a bot's veto, or "score" (not enough votes for) */
  blockedBy: Record<string, number>;
  /** refused because the swarm already held the coin */
  refused: number;
  taken: number;
  takenR: number;
  /** blocked signals followed to their exits anyway */
  shadowN: number;
  shadowR: number;
}

/** recorded trades as typed columns: compact to send between processes */
export interface TradeColumns {
  t: Float64Array;
  p: Float64Array;
  q: Float64Array;
  s: Uint8Array;
}
