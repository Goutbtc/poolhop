// Server-Sent Events hub: the server pushes a small "update" signal the
// instant a capture or fast scan lands; the browser then refetches the
// JSON views once. Push is a signal, REST stays the data path — no
// delta payloads, no market data over the stream, no secrets.

export const SSE_MAX_CLIENTS = 200;
export const SSE_HEARTBEAT_MS = 25_000;

export class SseHub {
  constructor({ maxClients = SSE_MAX_CLIENTS, heartbeatMs = SSE_HEARTBEAT_MS } = {}) {
    this.clients = new Set();
    this.maxClients = maxClients;
    this.heartbeatMs = heartbeatMs;
    this.timer = null;
  }

  get size() {
    return this.clients.size;
  }

  /** Returns false when at capacity (caller answers 503, browser polls). */
  add(res) {
    if (this.clients.size >= this.maxClients) return false;
    this.clients.add(res);
    this.#ensureHeartbeat();
    return true;
  }

  remove(res) {
    this.clients.delete(res);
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
