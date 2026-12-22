import type { ConnState } from '../core/types';

export interface ManagedSocketOptions {
  url: string | (() => string | Promise<string>);
  /** called on every (re)open; send subscriptions here */
  onOpen?: (ws: ManagedSocket) => void | Promise<void>;
  onMessage: (data: unknown, raw: string) => void;
  onState?: (state: ConnState, error?: string) => void;
  /** keepalive payload and period */
  ping?: { intervalMs: number; payload: () => string };
  /** treat this raw text as a pong and skip JSON parsing */
  isPong?: (raw: string) => boolean;
  /** reconnect if no message arrives for this long */
  staleMs?: number;
  binaryType?: BinaryType;
  /** non-JSON messages are passed as raw strings when true */
  rawText?: boolean;
}

/** how long a connection may take to open (longer after each one that did not: a slow line), and how long it must last for the pauses to start short again */
const OPEN_MS = 15_000;
const OPEN_MAX = 45_000;
const STEADY_MS = 10_000;

/** WebSocket with exponential-backoff reconnect, keepalive and stale detection. */
export class ManagedSocket {
  private ws: WebSocket | null = null;
  private closedByUser = false;
  private attempts = 0;
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private staleTimer: ReturnType<typeof setInterval> | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private lastMsg = 0;
  private openedAt = 0;
  private openMs = OPEN_MS;
  private openTimer: ReturnType<typeof setTimeout> | null = null;
  private online = () => this.retryNow();
  state: ConnState = 'idle';

  constructor(private opts: ManagedSocketOptions) {}

  async connect() {
    this.closedByUser = false;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    // the computer's line came back: no waiting out the pause between tries
    globalThis.addEventListener?.('online', this.online);
    this.setState('connecting');
    let url: string;
    try {
      url = typeof this.opts.url === 'string' ? this.opts.url : await this.opts.url();
    } catch (e) {
      this.setState('error', String(e));
      this.scheduleReconnect();
      return;
    }
    if (this.closedByUser) return;
    let ws: WebSocket;
    try {
      ws = new WebSocket(url);
    } catch (e) {
      this.setState('error', String(e));
      this.scheduleReconnect();
      return;
    }
    if (this.opts.binaryType) ws.binaryType = this.opts.binaryType;
    this.ws = ws;
    // a connection that neither opens nor fails is given up on
    this.openTimer = setTimeout(() => {
      this.openMs = Math.min(OPEN_MAX, this.openMs * 2);
      this.drop(ws, 'no answer, trying again');
    }, this.openMs);
    ws.onopen = () => {
      if (this.openTimer) clearTimeout(this.openTimer);
      this.openTimer = null;
      this.openedAt = Date.now();
      this.lastMsg = Date.now();
      this.setState('open');
      if (this.opts.ping) {
        const { intervalMs, payload } = this.opts.ping;
        this.pingTimer = setInterval(() => this.send(payload()), intervalMs);
      }
      if (this.opts.staleMs) {
        const staleMs = this.opts.staleMs;
        this.staleTimer = setInterval(() => {
          if (Date.now() - this.lastMsg > staleMs) {
            this.drop(ws, 'stale feed, reconnecting');
          }
        }, Math.min(5000, staleMs));
      }
      void this.opts.onOpen?.(this);
    };
    ws.onmessage = (ev) => {
      this.lastMsg = Date.now();
      const raw = typeof ev.data === 'string' ? ev.data : '';
      if (!raw) return;
      if (this.opts.isPong?.(raw)) return;
      let data: unknown;
      try {
        data = JSON.parse(raw);
      } catch {
        if (this.opts.rawText) data = raw;
        else return;
      }
      try {
        this.opts.onMessage(data, raw);
      } catch (e) {
        console.error('[ws] handler error', e);
      }
    };
    ws.onerror = () => {
      this.setState('error', 'socket error');
    };
    ws.onclose = (ev) => {
      if (this.ws !== ws) return; // dropped already
      this.clearTimers();
      this.ws = null;
      if (this.closedByUser) {
        this.setState('closed');
        return;
      }
      this.setState('error', `closed (${ev.code}${ev.reason ? ' ' + ev.reason : ''})`);
      this.scheduleReconnect();
    };
  }

  /**
   * A dead connection let go at once: closing it properly waits for the other side's answer, which on a dead
   * line never comes, and the feed stood still that much longer.
   */
  private drop(ws: WebSocket, why: string) {
    if (this.ws !== ws) return;
    this.clearTimers();
    this.ws = null;
    ws.onopen = ws.onmessage = ws.onerror = ws.onclose = null;
    try {
      ws.close();
    } catch {
      /* never opened */
    }
    this.setState('error', why);
    this.scheduleReconnect();
  }

  private retryNow() {
    if (this.closedByUser || !this.reconnectTimer) return;
    this.attempts = 0;
    void this.connect();
  }

  private scheduleReconnect() {
    if (this.closedByUser || this.reconnectTimer) return;
    // the pauses start short again only after a connection that lasted: one that opens and is closed at once, again
    // and again, would pass what an exchange allows (Hyperliquid: thirty new connections a minute)
    if (this.openedAt && Date.now() - this.openedAt > STEADY_MS) this.attempts = 0;
    this.openedAt = 0;
    const delay = Math.min(30_000, 500 * 2 ** this.attempts++) + Math.random() * 250;
    this.reconnectTimer = setTimeout(() => void this.connect(), delay);
  }

  /** Force a reconnect (e.g. after an order book sequence gap). */
  reconnect() {
    if (this.ws) this.ws.close();
    else void this.connect();
  }

  send(data: unknown) {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(typeof data === 'string' ? data : JSON.stringify(data));
      return true;
    }
    return false;
  }

  close() {
    this.closedByUser = true;
    globalThis.removeEventListener?.('online', this.online);
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    this.clearTimers();
    this.ws?.close();
    this.ws = null;
    this.setState('closed');
  }

  private clearTimers() {
    if (this.pingTimer) clearInterval(this.pingTimer);
    if (this.staleTimer) clearInterval(this.staleTimer);
    if (this.openTimer) clearTimeout(this.openTimer);
    this.pingTimer = this.staleTimer = this.openTimer = null;
  }

  private setState(s: ConnState, err?: string) {
    this.state = s;
    this.opts.onState?.(s, err);
  }
}

export async function fetchJson<T = any>(url: string, init?: RequestInit, timeoutMs = 15_000): Promise<T> {
  // in the desktop app REST goes through the main process: no CORS restrictions
  const bridge = (globalThis as { novus?: { net: { fetchJson(u: string, i?: unknown): Promise<unknown> } } }).novus;
  if (bridge && url.startsWith('https://')) {
    if (init?.signal?.aborted) throw new Error('aborted');
    return (await bridge.net.fetchJson(url, { method: init?.method, headers: init?.headers as Record<string, string> | undefined, body: init?.body as string | undefined })) as T;
  }
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { ...init, signal: ctrl.signal });
    if (!res.ok) throw new Error(`${res.status} ${res.statusText} — ${url}`);
    return (await res.json()) as T;
  } finally {
    clearTimeout(timer);
  }
}

export const num = (v: unknown): number => (typeof v === 'number' ? v : parseFloat(String(v)));
