import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";

// Test support: a fake of the mail provider's HTTP API on a loopback port (going-public stop 7). No test of the HTTP transport reaches
// the network: each case scripts what the fake answers, and the fake records every request it received, so a test can show what was
// sent (or that nothing was).

export interface RecordedRequest {
  method: string;
  path: string;
  headers: IncomingHttpHeaders;
  body: string;
}

/** What the fake does with one request. */
export type Reply =
  | { status: number; body?: unknown; headers?: Record<string, string> }
  /** Never answers: the client's time limit decides. */
  | { hang: true }
  /** Closes the connection without an answer. */
  | { drop: true };

export interface FakeMailApi {
  url: string;
  requests: RecordedRequest[];
  close(): Promise<void>;
}

/** Starts the fake. `reply` decides each answer; it sees the request already recorded. */
export async function startFakeMailApi(
  reply: (request: RecordedRequest) => Reply,
): Promise<FakeMailApi> {
  const requests: RecordedRequest[] = [];
  const server: Server = createServer((incoming, outgoing) => {
    const chunks: Buffer[] = [];
    incoming.on("data", (chunk: Buffer) => chunks.push(chunk));
    incoming.on("end", () => {
      const request: RecordedRequest = {
        method: incoming.method ?? "",
        path: incoming.url ?? "",
        headers: incoming.headers,
        body: Buffer.concat(chunks).toString("utf8"),
      };
      requests.push(request);
      const answer = reply(request);
      if ("hang" in answer) return;
      if ("drop" in answer) {
        incoming.socket.destroy();
        return;
      }
      const text = answer.body === undefined ? "" : JSON.stringify(answer.body);
      outgoing.writeHead(answer.status, {
        "Content-Type": "application/json",
        ...answer.headers,
      });
      outgoing.end(text);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

/** Resend's error body: `{ statusCode, name, message }`. */
export const resendError = (status: number, name: string, message = "a provider message") => ({
  status,
  body: { statusCode: status, name, message },
});
