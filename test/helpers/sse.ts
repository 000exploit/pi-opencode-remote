export interface SseEvent {
  id?: string;
  type: string;
  created?: number;
  location?: { directory: string };
  data: Record<string, any>;
}

export class SseClient {
  private readonly controller = new AbortController();
  private readonly queue: SseEvent[] = [];
  private waiters: { resolve: (event: SseEvent) => void; reject: (error: Error) => void; timer: NodeJS.Timeout }[] = [];
  private buffer = "";
  private closed = false;
  private readerDone = false;
  readonly response: Response;
  readonly rawFrames: string[] = [];

  private constructor(response: Response) {
    this.response = response;
  }

  static async open(url: string, token: string): Promise<SseClient> {
    const controller = new AbortController();
    const response = await fetch(url, {
      headers: {
        Authorization: `Basic ${Buffer.from(`opencode:${token}`).toString("base64")}`,
        Accept: "text/event-stream",
      },
      signal: controller.signal,
    });
    const client = new SseClient(response);
    // Replace controller with the one used for the fetch.
    (client as any).controller = controller;
    void client.pump();
    return client;
  }

  private async pump(): Promise<void> {
    const body = this.response.body;
    if (!body) return;
    const reader = body.getReader();
    const decoder = new TextDecoder();
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        this.buffer += decoder.decode(value, { stream: true });
        let index = this.buffer.indexOf("\n\n");
        while (index >= 0) {
          const frame = this.buffer.slice(0, index);
          this.buffer = this.buffer.slice(index + 2);
          this.handleFrame(frame);
          index = this.buffer.indexOf("\n\n");
        }
      }
    } catch {
      // Stream closed or aborted.
    } finally {
      this.readerDone = true;
      this.closed = true;
      for (const waiter of this.waiters.splice(0)) {
        clearTimeout(waiter.timer);
        waiter.reject(new Error("SSE stream ended"));
      }
    }
  }

  private handleFrame(frame: string): void {
    this.rawFrames.push(frame);
    const dataLines: string[] = [];
    for (const line of frame.split("\n")) {
      if (line.startsWith("data:")) dataLines.push(line.slice(5).trimStart());
    }
    if (dataLines.length === 0) return;
    let parsed: SseEvent;
    try {
      parsed = JSON.parse(dataLines.join("\n"));
    } catch {
      return;
    }
    const waiter = this.waiters.shift();
    if (waiter) {
      clearTimeout(waiter.timer);
      waiter.resolve(parsed);
    } else {
      this.queue.push(parsed);
    }
  }

  next(timeoutMs = 3000): Promise<SseEvent> {
    const queued = this.queue.shift();
    if (queued) return Promise.resolve(queued);
    if (this.closed) return Promise.reject(new Error("SSE stream ended"));
    return new Promise<SseEvent>((resolve, reject) => {
      const timer = setTimeout(() => {
        const index = this.waiters.findIndex((waiter) => waiter.timer === timer);
        if (index >= 0) this.waiters.splice(index, 1);
        reject(new Error("Timed out waiting for SSE event"));
      }, timeoutMs);
      this.waiters.push({ resolve, reject, timer });
    });
  }

  async collectUntil(predicate: (event: SseEvent) => boolean, timeoutMs = 3000): Promise<SseEvent[]> {
    const collected: SseEvent[] = [];
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const event = await this.next(Math.max(50, deadline - Date.now()));
      collected.push(event);
      if (predicate(event)) return collected;
    }
    throw new Error("Timed out waiting for matching SSE event");
  }

  close(): void {
    this.closed = true;
    this.controller.abort();
    for (const waiter of this.waiters.splice(0)) {
      clearTimeout(waiter.timer);
      waiter.reject(new Error("SSE closed"));
    }
  }
}
