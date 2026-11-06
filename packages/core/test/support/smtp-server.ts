import net from "node:net";

// A scripted SMTP server for tests: it answers each command with the reply the test chose, and records what it was sent. It
// speaks plain text only (no STARTTLS, no AUTH beyond PLAIN), which is all the SMTP transport tests need.

export interface SmtpScript {
  /** The first line the server sends; "silent" sends nothing (a greeting timeout). Default "220 test ESMTP". */
  greeting?: string;
  mailFrom?: string;
  rcpt?: string;
  data?: string;
  /** The reply once the message ends with ".". */
  afterData?: string;
  auth?: string;
  /** Advertise STARTTLS in EHLO (it is never actually available). Default false. */
  advertiseStarttls?: boolean;
}

export interface ScriptedSmtp {
  port: number;
  /** Every command line the client sent, in order (not the message body). */
  commands: string[];
  /** The message bodies the client sent. */
  bodies: string[];
  connections: () => number;
  close(): Promise<void>;
}

export async function startSmtp(script: SmtpScript = {}): Promise<ScriptedSmtp> {
  const commands: string[] = [];
  const bodies: string[] = [];
  let connections = 0;
  const sockets = new Set<net.Socket>();

  const server = net.createServer((socket) => {
    connections += 1;
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => undefined);
    socket.setEncoding("utf8");
    const greeting = script.greeting ?? "220 test ESMTP\r\n";
    if (script.greeting !== "silent") socket.write(greeting);
    if (/^[45]/.test(greeting)) setTimeout(() => socket.end(), 20);
    let buffer = "";
    let body: string[] | undefined;
    socket.on("data", (chunk: string) => {
      buffer += chunk;
      for (;;) {
        const end = buffer.indexOf("\r\n");
        if (end < 0) return;
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        if (body !== undefined) {
          if (line === ".") {
            bodies.push(body.join("\r\n"));
            body = undefined;
            socket.write(script.afterData ?? "250 queued\r\n");
          } else body.push(line);
          continue;
        }
        commands.push(line);
        const upper = line.toUpperCase();
        if (upper.startsWith("EHLO") || upper.startsWith("HELO")) {
          socket.write(
            `250-test\r\n${script.advertiseStarttls === true ? "250-STARTTLS\r\n" : ""}250 AUTH PLAIN LOGIN\r\n`,
          );
        } else if (upper.startsWith("AUTH")) socket.write(script.auth ?? "235 ok\r\n");
        else if (upper.startsWith("MAIL FROM")) socket.write(script.mailFrom ?? "250 ok\r\n");
        else if (upper.startsWith("RCPT TO")) socket.write(script.rcpt ?? "250 ok\r\n");
        else if (upper === "DATA") {
          const reply = script.data ?? "354 go\r\n";
          socket.write(reply);
          if (reply.startsWith("354")) body = [];
        } else if (upper.startsWith("QUIT")) socket.end("221 bye\r\n");
        else if (upper === "STARTTLS") socket.write("502 5.5.1 STARTTLS is not supported\r\n");
        else socket.write("250 ok\r\n");
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    port: (server.address() as net.AddressInfo).port,
    commands,
    bodies,
    connections: () => connections,
    close: () =>
      new Promise<void>((resolve) => {
        for (const socket of sockets) socket.destroy();
        server.close(() => resolve());
      }),
  };
}

/** A port nothing listens on: a connection to it is refused. */
export async function closedPort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as net.AddressInfo;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}
