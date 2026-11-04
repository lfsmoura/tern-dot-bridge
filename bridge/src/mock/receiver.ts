import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { Clock } from "../clock.ts";
import { systemClock } from "../clock.ts";

// A stand-in for ChatGPT's callback endpoint: verifies Standard Webhooks
// signatures with the secret it handed out, echoes verification challenges,
// rejects bad signatures, and records deliveries (deduplicating replays by
// webhook-id). A 2xx here proves receipt only — never that a dot displayed anything.
// Verification is implemented from the Standard Webhooks formula directly (not
// the signing library), so tests cross-check the sender against the spec.

export type Received = { webhookId: string; subscriptionId: string; body: unknown; duplicate: boolean; signatures: number };

export class MockReceiver {
  readonly secret = `whsec_${randomBytes(32).toString("base64")}`;
  /** Extra secrets accepted during a rotation test. */
  readonly extraSecrets: string[] = [];
  readonly received: Received[] = [];
  readonly rejected: Array<{ reason: string }> = [];
  /** Queue of HTTP statuses to answer with before behaving normally (e.g. [503, 503]). */
  readonly failWith: number[] = [];
  /** When false, verification requests get a wrong challenge back. */
  echoChallenge = true;
  #seen = new Set<string>();
  #server: Server | null = null;
  readonly #clock: Clock;
  port = 0;

  constructor(clock: Clock = systemClock) {
    this.#clock = clock;
  }

  get url(): string {
    return `http://127.0.0.1:${this.port}/hook`;
  }

  /** HMAC-SHA256(base64decode(secret after whsec_), id.timestamp.body), v1 signatures, ±5 min tolerance. */
  #verify(raw: string, headers: { "webhook-id": string; "webhook-timestamp": string; "webhook-signature": string }): boolean {
    const ts = Number(headers["webhook-timestamp"]);
    if (!Number.isInteger(ts) || Math.abs(this.#clock.now() / 1000 - ts) > 300) return false;
    const signed = `${headers["webhook-id"]}.${ts}.${raw}`;
    const presented = headers["webhook-signature"].split(" ").filter((s) => s.startsWith("v1,")).map((s) => Buffer.from(s.slice(3), "base64"));
    for (const secret of [this.secret, ...this.extraSecrets]) {
      const expected = createHmac("sha256", Buffer.from(secret.slice(6), "base64")).update(signed).digest();
      if (presented.some((p) => p.length === expected.length && timingSafeEqual(p, expected))) return true;
    }
    return false;
  }

  async start(): Promise<this> {
    this.#server = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const raw = Buffer.concat(chunks).toString("utf8");
      const headers = {
        "webhook-id": String(req.headers["webhook-id"] ?? ""),
        "webhook-timestamp": String(req.headers["webhook-timestamp"] ?? ""),
        "webhook-signature": String(req.headers["webhook-signature"] ?? ""),
      };
      if (!this.#verify(raw, headers)) {
        this.rejected.push({ reason: "invalid_signature" });
        res.writeHead(401).end();
        return;
      }
      const status = this.failWith.shift();
      if (status !== undefined) {
        res.writeHead(status).end();
        return;
      }
      const body = JSON.parse(raw);
      if (body.type === "verification") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ challenge: this.echoChallenge ? body.challenge : "wrong" }));
        return;
      }
      const duplicate = this.#seen.has(headers["webhook-id"]);
      this.#seen.add(headers["webhook-id"]);
      this.received.push({
        webhookId: headers["webhook-id"],
        subscriptionId: String(req.headers["x-mcp-subscription-id"] ?? ""),
        body,
        duplicate,
        signatures: headers["webhook-signature"].split(" ").length,
      });
      res.writeHead(204).end();
    });
    const { promise, resolve } = Promise.withResolvers<void>();
    this.#server.listen(0, "127.0.0.1", () => resolve());
    await promise;
    this.port = (this.#server.address() as AddressInfo).port;
    return this;
  }

  async stop() {
    const { promise, resolve } = Promise.withResolvers<void>();
    this.#server?.close(() => resolve());
    this.#server?.closeAllConnections();
    await promise;
  }
}
