import { createECDH, randomBytes, type ECDH } from "node:crypto";
import { createServer, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import { onTestFinished } from "vitest";
import ece from "http_ece";
import type { PushPayload } from "@knotebook/shared";

export interface BrowserKeys {
  ecdh: ECDH;
  p256dh: string;
  auth: string;
  authSecret: Buffer;
}

export function newBrowserKeys(): BrowserKeys {
  const ecdh = createECDH("prime256v1");
  ecdh.generateKeys();
  const authSecret = randomBytes(16);
  return { ecdh, p256dh: ecdh.getPublicKey().toString("base64url"), auth: authSecret.toString("base64url"), authSecret };
}

export function decryptPush(body: Buffer, keys: BrowserKeys): PushPayload {
  const plain = ece.decrypt(body, { version: "aes128gcm", privateKey: keys.ecdh, authSecret: keys.authSecret });
  return JSON.parse(plain.toString("utf8")) as PushPayload;
}

export interface FakePushRequest {
  path: string;
  headers: IncomingHttpHeaders;
  body: Buffer;
}

export interface FakePushService {
  origin: string;
  requests: FakePushRequest[];
  /** Status the next and later requests get. */
  respondWith(status: number): void;
  endpoint(name: string): string;
}

export async function startFakePushService(): Promise<FakePushService> {
  let status = 201;
  const requests: FakePushRequest[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      requests.push({ path: req.url ?? "", headers: req.headers, body: Buffer.concat(chunks) });
      res.statusCode = status;
      res.end();
    });
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  onTestFinished(() => new Promise<void>(resolve => server.close(() => resolve())));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    origin,
    requests,
    respondWith(next) {
      status = next;
    },
    endpoint: name => `${origin}/push/${name}`,
  };
}
