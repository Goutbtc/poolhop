// Server-Sent Events hub: the server pushes a small "update" signal the
// instant a capture or fast scan lands; the browser then refetches the
// JSON views once. Push is a signal, REST stays the data path — no
// delta payloads, no market data over the stream, no secrets.

export const SSE_MAX_CLIENTS = 200;
export const SSE_MAX_PER_IP = 5;
export const SSE_HEARTBEAT_MS = 25_000;

export class SseHub {
  constructor({ maxClients = SSE_MAX_CLIENTS, maxPerIp = SSE_MAX_PER_IP, heartbeatMs = SSE_HEARTBEAT_MS } = {}) {
    this.clients = new Set();
    this.clientIps = new Map(); // res -> ip, for the per-IP cap
    this.ipCounts = new Map();
    this.maxClients = maxClients;
    this.maxPerIp = maxPerIp;
    this.heartbeatMs = heartbeatMs;
    this.timer = null;
  }

  get size() {
    return this.clients.size;
  }

  /** True when a new stream from this IP fits both caps. */
  canAdd(ip = null) {
    if (this.clients.size >= this.maxClients) return false;
    if (ip && (this.ipCounts.get(ip) ?? 0) >= this.maxPerIp) return false;
    return true;
  }

  /** Returns false when at capacity (caller answers 503, browser polls).
      The per-IP cap stops one visitor holding every slot and pushing
      everyone else onto polling; 5 covers a household of tabs. */
  add(res, ip = null) {
    if (!this.canAdd(ip)) return false;
    this.clients.add(res);
    if (ip) {
      this.clientIps.set(res, ip);
      this.ipCounts.set(ip, (this.ipCounts.get(ip) ?? 0) + 1);
    }
    this.#ensureHeartbeat();
    return true;
  }

  remove(res) {
    if (this.clients.delete(res)) {
      const ip = this.clientIps.get(res);
      if (ip) {
        this.clientIps.delete(res);
        const left = (this.ipCounts.get(ip) ?? 1) - 1;
        if (left > 0) this.ipCounts.set(ip, left);
        else this.ipCounts.delete(ip);
      }
    }
    if (!this.clients.size && this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  broadcast(event, data) {
    const frame = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const res of [...this.clients]) {
      try {
        res.write(frame);
      } catch {
        this.remove(res); // dead client: drop it, never leak or crash
      }
    }
  }

  #ensureHeartbeat() {
    if (this.timer) return;
    // Comment frames keep proxies from idling the connection out.
    this.timer = setInterval(() => {
      for (const res of [...this.clients]) {
        try {
          res.write(": heartbeat\n\n");
        } catch {
          this.remove(res);
        }
      }
      if (!this.clients.size && this.timer) {
        clearInterval(this.timer);
        this.timer = null;
      }
    }, this.heartbeatMs);
    this.timer.unref?.();
  }
}

export function sseHeaders() {
  return {
    "content-type": "text/event-stream",
    "cache-control": "no-cache, no-transform",
    connection: "keep-alive",
    "x-accel-buffering": "no",
  };
}
