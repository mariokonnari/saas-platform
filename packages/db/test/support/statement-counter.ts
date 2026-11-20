import net from "node:net";

// Test support: count the SQL statements a child process sends, ON THE WIRE (authorization foundation stop 2). The API runs in
// its own process with its own pool, and production code has no counting seam (none should exist), so the count is taken
// between the API and PostgreSQL: a TCP proxy that forwards every byte unchanged, in both directions, and reads the frontend
// messages the API sends. ADR 0011's "exactly one membership query, and no organization-existence query" is then a number a
// test reads, not a property of the code read by eye.
//
// What it reads (the PostgreSQL frontend/backend protocol, version 3): the untyped startup packet (and an SSLRequest or
// GSSENCRequest before it, which the local server answers with "N"), then typed messages: a byte, a 32-bit length that counts
// itself, the body. A simple Query ('Q') carries its text; an extended-protocol Parse ('P') carries a statement name and then
// the text. node-postgres sends a Parse for every parameterized statement (Drizzle names none), so every statement the API
// runs is one 'Q' or one 'P'. Bind and Execute carry parameters and are not recorded: the counter keeps SQL text only, never a
// value. STATED LIMIT: a named prepared statement re-executed without a new Parse would be counted once; nothing in this
// repository names one. TLS is not supported: the local and CI servers are reached without it, as `.env.example` says.
//
// Stop 3 added two things, for "the read is alone in its own short transaction, committed before the answer":
//   - each statement carries the number of the connection that sent it, so a test can read one transaction in order;
//   - `holdNext` keeps ONE chosen message (and everything after it on that connection) from reaching the server until the test
//     releases it. Holding the COMMIT of a read lets a test show that no answer leaves the API while its transaction is open.
// To hold a message whole, the proxy forwards the frontend direction message by message, as it reads them (a partial
// message waits in the buffer for its last bytes); the backend direction is forwarded as it comes.

export interface CountedStatement {
  /** "Q" for a simple query, "P" for a Parse. */
  kind: "Q" | "P";
  text: string;
  /** Which client connection sent it: 1 for the first the proxy accepted, 2 for the next, and so on. */
  connection: number;
}

/** One held message: `reached` resolves when it arrives (and is held); `release` lets it and what followed it through. */
export interface HeldStatement {
  reached: Promise<CountedStatement>;
  release(): void;
}

export interface StatementCounter {
  /** The connection string to give the child: the same as `target`, with the proxy's host and port. */
  url: string;
  /** Every statement seen so far, in the order each connection sent it. */
  statements(): readonly CountedStatement[];
  /** The statements seen after `mark`, a value of `statements().length` taken earlier. */
  since(mark: number): readonly CountedStatement[];
  /**
   * Holds the next statement for which `match` is true, given the statement and the ones its connection sent before it. Only one
   * hold may be pending at a time. A held statement is still counted when it arrives (before the server sees it).
   */
  holdNext(
    match: (statement: CountedStatement, earlier: readonly CountedStatement[]) => boolean,
  ): HeldStatement;
  close(): Promise<void>;
}

const SSL_REQUEST = 80877103;
const GSSENC_REQUEST = 80877104;

interface Frame {
  bytes: Buffer;
  statement?: Omit<CountedStatement, "connection">;
}

/** Reads the frontend messages of one connection from its chunks: every complete message, with its statement if it is one. */
function frontendReader() {
  let buffered = Buffer.alloc(0);
  let startup = true;
  return (chunk: Buffer): Frame[] => {
    buffered = Buffer.concat([buffered, chunk]);
    const frames: Frame[] = [];
    for (;;) {
      if (startup) {
        if (buffered.length < 8) return frames;
        const length = buffered.readInt32BE(0);
        if (buffered.length < length) return frames;
        const code = buffered.readInt32BE(4);
        frames.push({ bytes: buffered.subarray(0, length) });
        buffered = buffered.subarray(length);
        // An SSL or GSS request is followed by the real startup packet; anything else WAS the startup packet.
        if (code !== SSL_REQUEST && code !== GSSENC_REQUEST) startup = false;
        continue;
      }
      if (buffered.length < 5) return frames;
      const type = String.fromCharCode(buffered[0]!);
      const length = buffered.readInt32BE(1);
      if (buffered.length < 1 + length) return frames;
      const bytes = buffered.subarray(0, 1 + length);
      const body = buffered.subarray(5, 1 + length);
      buffered = buffered.subarray(1 + length);
      if (type === "Q") {
        frames.push({
          bytes,
          statement: { kind: "Q", text: body.subarray(0, body.indexOf(0)).toString("utf8") },
        });
      } else if (type === "P") {
        const nameEnd = body.indexOf(0);
        const textEnd = body.indexOf(0, nameEnd + 1);
        frames.push({
          bytes,
          statement: {
            kind: "P",
            text: body.subarray(nameEnd + 1, textEnd).toString("utf8"),
          },
        });
      } else {
        frames.push({ bytes });
      }
    }
  };
}

interface PendingHold {
  match: (statement: CountedStatement, earlier: readonly CountedStatement[]) => boolean;
  arrived: (statement: CountedStatement) => void;
  /** Set when the held statement arrives: lets the held connection go on. */
  resume?: () => void;
  released: boolean;
}

/** Starts a proxy in front of the server of `target` (a postgres:// URL) on 127.0.0.1 and an ephemeral port. */
export async function startStatementCounter(target: string): Promise<StatementCounter> {
  const upstream = new URL(target);
  const seen: CountedStatement[] = [];
  const sockets = new Set<net.Socket>();
  let connections = 0;
  let pendingHold: PendingHold | undefined;

  const server = net.createServer((client) => {
    connections += 1;
    const connection = connections;
    const backend = net.connect(Number(upstream.port || 5432), upstream.hostname);
    sockets.add(client);
    sockets.add(backend);
    const read = frontendReader();
    const mine: CountedStatement[] = [];
    // While a statement of this connection is held, it and every message after it wait here, in order.
    let queued: Buffer[] | undefined;

    client.on("data", (chunk: Buffer) => {
      for (const frame of read(chunk)) {
        if (frame.statement !== undefined) {
          // Recorded BEFORE it is forwarded, so a statement is counted before the server can answer it, and therefore before
          // the HTTP response that waits for that answer: no race between the count and the response.
          const statement: CountedStatement = { ...frame.statement, connection };
          const hold = pendingHold;
          if (
            queued === undefined &&
            hold !== undefined &&
            !hold.released &&
            hold.resume === undefined &&
            hold.match(statement, [...mine])
          ) {
            queued = [];
            hold.resume = () => {
              const waiting = queued ?? [];
              queued = undefined;
              for (const bytes of waiting) backend.write(bytes);
            };
            if (pendingHold === hold) pendingHold = undefined;
            hold.arrived(statement);
          }
          seen.push(statement);
          mine.push(statement);
        }
        if (queued !== undefined) queued.push(Buffer.from(frame.bytes));
        else backend.write(frame.bytes);
      }
    });
    backend.on("data", (chunk: Buffer) => client.write(chunk));
    const end = () => {
      client.destroy();
      backend.destroy();
      sockets.delete(client);
      sockets.delete(backend);
    };
    client.on("close", end);
    backend.on("close", end);
    client.on("error", end);
    backend.on("error", end);
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address() as net.AddressInfo;
  const url = new URL(target);
  url.hostname = "127.0.0.1";
  url.port = String(address.port);
  return {
    url: url.toString(),
    statements: () => [...seen],
    since: (mark) => seen.slice(mark),
    holdNext(match) {
      if (pendingHold !== undefined) throw new Error("a hold is already pending");
      let arrived!: (statement: CountedStatement) => void;
      const reached = new Promise<CountedStatement>((resolve) => {
        arrived = resolve;
      });
      const hold: PendingHold = { match, arrived, released: false };
      pendingHold = hold;
      return {
        reached,
        release() {
          hold.released = true;
          if (pendingHold === hold) pendingHold = undefined;
          hold.resume?.();
        },
      };
    },
    close: () =>
      new Promise<void>((resolve) => {
        for (const socket of sockets) socket.destroy();
        server.close(() => resolve());
      }),
  };
}
