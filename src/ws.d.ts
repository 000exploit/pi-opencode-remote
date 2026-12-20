declare module "ws" {
  import { EventEmitter } from "node:events";
  import type { IncomingMessage } from "node:http";
  import type { Duplex } from "node:stream";

  export type RawData = Buffer | ArrayBuffer | Buffer[];

  export interface ClientOptions {
    headers?: Record<string, string>;
    protocols?: string | string[];
    handshakeTimeout?: number;
    perMessageDeflate?: boolean;
    [key: string]: unknown;
  }

  export class WebSocket extends EventEmitter {
    static readonly CONNECTING = 0;
    static readonly OPEN = 1;
    static readonly CLOSING = 2;
    static readonly CLOSED = 3;
    readonly readyState: number;
    readonly bufferedAmount: number;
    constructor(address: string | URL, options?: ClientOptions);
    send(
      data: string | Buffer | ArrayBuffer | Buffer[],
      options?: { binary?: boolean; mask?: boolean; compress?: boolean },
      cb?: (err?: Error) => void,
    ): void;
    close(code?: number, data?: string | Buffer): void;
    terminate(): void;
    ping(data?: unknown, mask?: boolean, cb?: (err?: Error) => void): void;
    pong(data?: unknown, mask?: boolean, cb?: (err?: Error) => void): void;
    on(event: "open", listener: () => void): this;
    on(event: "message", listener: (data: RawData, isBinary: boolean) => void): this;
    on(event: "close", listener: (code: number, reason: Buffer) => void): this;
    on(event: "error", listener: (err: Error) => void): this;
    on(event: string | symbol, listener: (...args: any[]) => void): this;
    once(event: string | symbol, listener: (...args: any[]) => void): this;
    removeAllListeners(event?: string | symbol): this;
  }

  export interface ServerOptions {
    noServer?: boolean;
    clientTracking?: boolean;
    perMessageDeflate?: boolean;
    maxPayload?: number;
  }

  export class WebSocketServer extends EventEmitter {
    constructor(options?: ServerOptions, callback?: () => void);
    handleUpgrade(
      req: IncomingMessage,
      socket: Duplex,
      head: Buffer,
      callback: (ws: WebSocket, req: IncomingMessage) => void,
    ): void;
    close(cb?: (err?: Error) => void): void;
    readonly clients: Set<WebSocket>;
  }

  export default WebSocket;
}
