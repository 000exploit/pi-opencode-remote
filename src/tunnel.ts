export type TunnelPhase = "stopped" | "connecting" | "connected" | "reconnecting" | "error";

export interface TunnelState {
  phase: TunnelPhase;
  url?: string;
  hostname?: string;
  lastError?: string;
}

export interface TunnelHandle {
  readonly state: () => TunnelState;
  close(): Promise<void>;
}

export interface ConnectTunnelOptions {
  /** Local `host:port` target that the tunnel root route (`@`) forwards to. */
  target: string;
  signal?: AbortSignal;
  onState?: (state: TunnelState) => void;
}

interface OpenTunnelConnectionLike {
  urls: Record<string, string>;
  status(): { state: string; hostname?: string; lastError?: string };
  closed: Promise<void>;
  close(): Promise<void>;
}

interface OpenTunnelClientModule {
  create(options?: Record<string, unknown>): {
    tunnel: {
      connect(options: {
        routes: Record<string, string>;
        signal?: AbortSignal;
        onEvent?: (event: Record<string, unknown>) => void;
        onRouteConflict?: "retry" | "fail";
      }): Promise<OpenTunnelConnectionLike>;
    };
    dispose?(): Promise<void>;
  };
}

/**
 * Start an OpenTunnel blind-TLS tunnel through `@opentunnel/client`.
 *
 * The tunnel is owned by the service (not by the command invocation) and reconnects
 * with the SDK's backoff until `close()` is called. Throws a descriptive error when the
 * optional SDK is unavailable so remote mode is reported as blocked instead of silently
 * falling back to an exposed listener.
 */
export async function connectOpenTunnel(options: ConnectTunnelOptions): Promise<TunnelHandle> {
  let sdk: OpenTunnelClientModule;
  try {
    sdk = (await import("@opentunnel/client")) as unknown as OpenTunnelClientModule;
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(
      `OpenTunnel SDK (@opentunnel/client) is unavailable in this Pi runtime (${reason}). ` +
        "Remote mode is blocked; LAN/local mode still works.",
    );
  }

  let state: TunnelState = { phase: "connecting" };
  const update = (next: TunnelState) => {
    state = next;
    options.onState?.(state);
  };

  const client = sdk.create();
  let connection: OpenTunnelConnectionLike;
  try {
    connection = await client.tunnel.connect({
      routes: { "@": options.target },
      signal: options.signal,
      onEvent: (event) => {
        const type = typeof event.type === "string" ? event.type : "";
        const hostname = state.hostname;
        const url = state.url;
        if (type === "connecting") {
          update({ phase: "connecting", hostname, url });
        } else if (type === "connected") {
          update({ phase: "connected", hostname, url });
        } else if (type === "disconnected" || type === "reconnecting") {
          update({
            phase: "reconnecting",
            hostname,
            url,
            lastError: typeof event.reason === "string" ? event.reason : undefined,
          });
        } else if (type === "route-conflict") {
          update({ phase: "reconnecting", hostname, url, lastError: "route conflict" });
        } else if (type === "stopped") {
          update({
            phase: "stopped",
            hostname,
            url,
            lastError: typeof event.error === "string" ? event.error : undefined,
          });
        }
      },
    });
  } catch (error) {
    try {
      await client.dispose?.();
    } catch {
      // Ignore cleanup failure; the original error is what matters.
    }
    throw error;
  }

  const url = connection.urls["@"] ?? Object.values(connection.urls)[0];
  const status = connection.status();
  update({
    phase: "connected",
    url,
    hostname: status.hostname ?? connection.urls["@"]?.replace(/^https?:\/\//, ""),
  });

  let closed = false;
  connection.closed
    .then(() => {
      if (!closed) {
        const current = connection.status();
        update({
          phase: "stopped",
          hostname: state.hostname,
          url: state.url,
          lastError: current.lastError ?? state.lastError,
        });
      }
    })
    .catch((error: unknown) => {
      if (!closed) {
        update({
          phase: "error",
          hostname: state.hostname,
          url: state.url,
          lastError: error instanceof Error ? error.message : String(error),
        });
      }
    });

  return {
    state: () => state,
    async close() {
      if (closed) return;
      closed = true;
      update({ phase: "stopped", hostname: state.hostname, url: state.url });
      try {
        await connection.close();
      } catch {
        // Closing an already closed tunnel is fine.
      }
      try {
        await client.dispose?.();
      } catch {
        // Best effort.
      }
    },
  };
}
