import { afterEach, describe, expect, it } from "vite-plus/test";
import { configureSmtpConnector, createEmailTransport } from "../services/email-service";
import type { SmtpConnector, SmtpSocket } from "../services/email-service";

/** A scripted SMTP server behind the `cloudflare:sockets` socket shape. */
function fakeSmtp(opts: { starttls: boolean }) {
  const log: string[] = [];
  const data: string[] = [];
  let tlsUpgraded = false;
  const make = (): SmtpSocket => {
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    const enc = new TextEncoder();
    const reply = (s: string) => controller.enqueue(enc.encode(`${s}\r\n`));
    let inData = false;
    let pending = "";
    const readable = new ReadableStream<Uint8Array>({
      start(c) {
        controller = c;
        if (!tlsUpgraded) reply("220 smtp.example.com ESMTP");
      },
    });
    const writable = new WritableStream<Uint8Array>({
      write(chunk) {
        pending += new TextDecoder().decode(chunk);
        let idx: number;
        while ((idx = pending.indexOf("\r\n")) >= 0) {
          const line = pending.slice(0, idx);
          pending = pending.slice(idx + 2);
          if (inData) {
            if (line === ".") {
              inData = false;
              reply("250 2.0.0 queued as 12345");
            } else data.push(line);
            continue;
          }
          log.push(line);
          if (line.startsWith("EHLO")) {
            reply(
              `250-smtp.example.com${opts.starttls && !tlsUpgraded ? "\r\n250-STARTTLS" : ""}\r\n250 AUTH PLAIN LOGIN`,
            );
          } else if (line === "STARTTLS") reply("220 Ready to start TLS");
          else if (line.startsWith("AUTH PLAIN")) reply("235 Authenticated");
          else if (line.startsWith("MAIL FROM") || line.startsWith("RCPT TO")) reply("250 OK");
          else if (line === "DATA") {
            inData = true;
            reply("354 End data with <CR><LF>.<CR><LF>");
          } else if (line === "QUIT") reply("221 Bye");
        }
      },
    });
    return {
      readable,
      writable,
      opened: Promise.resolve({}),
      closed: Promise.resolve(),
      close: async () => undefined,
      startTls: () => {
        tlsUpgraded = true;
        log.push("<tls>");
        return make();
      },
    };
  };
  const connector: SmtpConnector = () => make();
  return { connector, log, data };
}

const config = {
  provider: "smtp" as const,
  apiKey: null,
  host: "smtp.example.com",
  port: 587,
  secure: false,
  user: "mailer",
  pass: "secret",
  from: "billing@example.com",
  fromName: "Acme Inc.",
  allowInsecure: false,
};
const message = {
  from: "billing@example.com",
  fromName: "Acme Inc.",
  to: ["jane@example.com"],
  cc: [],
  subject: "Hi",
  body: "Hello",
};

afterEach(() => configureSmtpConnector(null));

describe("SMTP over Workers sockets", () => {
  it("upgrades with STARTTLS before authenticating and delivers", async () => {
    const server = fakeSmtp({ starttls: true });
    configureSmtpConnector(server.connector);
    const result = await createEmailTransport(config)!.send(message);
    expect(result.response).toContain("queued");
    const tlsAt = server.log.indexOf("<tls>");
    const authAt = server.log.findIndex((l) => l.startsWith("AUTH"));
    expect(tlsAt).toBeGreaterThan(-1);
    expect(authAt).toBeGreaterThan(tlsAt);
    expect(server.log).toContain("RCPT TO:<jane@example.com>");
  });

  it("sends the Reply-To header", async () => {
    const server = fakeSmtp({ starttls: true });
    configureSmtpConnector(server.connector);
    await createEmailTransport(config)!.send({ ...message, replyTo: "replies@example.com" });
    expect(server.data).toContain("Reply-To: replies@example.com");
  });

  it("refuses to send credentials when the server offers no STARTTLS", async () => {
    const server = fakeSmtp({ starttls: false });
    configureSmtpConnector(server.connector);
    await expect(createEmailTransport(config)!.send(message)).rejects.toThrow(/STARTTLS/);
    expect(server.log.some((l) => l.startsWith("AUTH"))).toBe(false);
  });
});
