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

export interface CountedStatement {
  /** "Q" for a simple query, "P" for a Parse. */
  kind: "Q" | "P";
  text: string;
}

export interface StatementCounter {
  /** The connection string to give the child: the same as `target`, with the proxy's host and port. */
  url: string;
  /** Every statement seen so far, in the order each connection sent it. */
  statements(): readonly CountedStatement[];
  /** The statements seen after `mark`, a value of `statements().length` taken earlier. */
  since(mark: number): readonly CountedStatement[];
  close(): Promise<void>;
}

const SSL_REQUEST = 80877103;
const GSSENC_REQUEST = 80877104;

/** Reads the frontend messages of one connection from its chunks, and calls `record` for each Query and Parse. */
function frontendReader(record: (statement: CountedStatement) => void) {
  let buffered = Buffer.alloc(0);
  let startup = true;
  return (chunk: Buffer) => {
    buffered = Buffer.concat([buffered, chunk]);
    for (;;) {
      if (startup) {
        if (buffered.length < 8) return;
        const length = buffered.readInt32BE(0);
        if (buffered.length < length) return;
        const code = buffered.readInt32BE(4);
        buffered = buffered.subarray(length);
        // An SSL or GSS request is followed by the real startup packet; anything else WAS the startup packet.
        if (code !== SSL_REQUEST && code !== GSSENC_REQUEST) startup = false;
        continue;
      }
      if (buffered.length < 5) return;
      const type = String.fromCharCode(buffered[0]!);
      const length = buffered.readInt32BE(1);
      if (buffered.length < 1 + length) return;
      const body = buffered.subarray(5, 1 + length);
      buffered = buffered.subarray(1 + length);
      if (type === "Q") {
        record({ kind: "Q", text: body.subarray(0, body.indexOf(0)).toString("utf8") });
      } else if (type === "P") {
        const nameEnd = body.indexOf(0);
        const textEnd = body.indexOf(0, nameEnd + 1);
        record({ kind: "P", text: body.subarray(nameEnd + 1, textEnd).toString("utf8") });
      }
    }
  };
}

/** Starts a proxy in front of the server of `target` (a postgres:// URL) on 127.0.0.1 and an ephemeral port. */
export async function startStatementCounter(target: string): Promise<StatementCounter> {
  const upstream = new URL(target);
  const seen: CountedStatement[] = [];
  const sockets = new Set<net.Socket>();
  const server = net.createServer((client) => {
    const backend = net.connect(Number(upstream.port || 5432), upstream.hostname);
    sockets.add(client);
    sockets.add(backend);
    const read = frontendReader((statement) => seen.push(statement));
    client.on("data", (chunk: Buffer) => {
      // Recorded BEFORE it is forwarded, so a statement is counted before the server can answer it, and therefore before the
      // HTTP response that waits for that answer: no race between the count and the response.
      read(chunk);
      backend.write(chunk);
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
    close: () =>
      new Promise<void>((resolve) => {
        for (const socket of sockets) socket.destroy();
        server.close(() => resolve());
      }),
  };
}
