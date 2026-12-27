import { Router, type Request } from "express";
import { createHmac, timingSafeEqual } from "node:crypto";

type MachineTelemetry = {
  machine?: string;
  collectedAt?: string;
  gpu?: unknown;
  cpuProcesses?: unknown[];
  [key: string]: unknown;
};

// Extend Express' Request with the raw (pre-parse) body captured by
// express.json({ verify }) in server.ts. Signing the raw bytes avoids any
// JSON re-serialization mismatch between the Python client and this server.
declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      rawBody?: Buffer;
    }
  }
}

// Requests older/newer than this are rejected, so a captured request cannot
// be replayed indefinitely. The client and server clocks must be roughly in
// sync (both should use NTP); 5 minutes leaves ample room for skew.
const MAX_CLOCK_SKEW_SECONDS = 5 * 60;
// Nonces are remembered this long so a replayed request is rejected even
// inside the clock-skew window. In-memory only: fine for a single Render
// instance (a restart just clears the set, bounded by the skew window).
const NONCE_TTL_MS = 10 * 60 * 1000;
// Minimum secret length. Generate with: openssl rand -hex 32  (64 chars)
const MIN_SECRET_LENGTH = 32;

function escapeHtml(value: unknown): string {
  return String(value).replace(/[&<>"']/g, (character) => {
    const escapedCharacters: Record<string, string> = {
      "&": "&amp;",
      "<": "&lt;",
      ">": "&gt;",
      '"': "&quot;",
      "'": "&#39;",
    };

    return escapedCharacters[character];
  });
}

function isValidTelemetry(body: unknown): body is MachineTelemetry {
  if (!body || typeof body !== "object" || Array.isArray(body)) return false;
  const record = body as Record<string, unknown>;
  if (record.machine !== undefined && typeof record.machine !== "string")
    return false;
  if (
    record.collectedAt !== undefined &&
    typeof record.collectedAt !== "string"
  )
    return false;
  if (
    record.gpu !== undefined &&
    record.gpu !== null &&
    typeof record.gpu !== "object"
  )
    return false;
  if (
    record.cpuProcesses !== undefined &&
    !Array.isArray(record.cpuProcesses)
  )
    return false;
  return true;
}

export function createMachineTelemetryRouter(): Router {
  const router = Router();
  // Read once at startup so a missing/weak secret is visible in logs.
  const secret = process.env.TELEMETRY_SECRET ?? "";
  if (secret.length < MIN_SECRET_LENGTH) {
    console.warn(
      `TELEMETRY_SECRET is not set (or < ${MIN_SECRET_LENGTH} chars): ` +
        "POST /machine-data will reject all requests (fail-closed). " +
        "Generate one with: openssl rand -hex 32",
    );
  }

  let latestMachineTelemetry: { data: MachineTelemetry } | null = null;
  const seenNonces = new Map<string, number>(); // nonce -> expiry epoch ms

  const pruneNonces = () => {
    const now = Date.now();
    for (const [nonce, expiry] of seenNonces) {
      if (expiry <= now) seenNonces.delete(nonce);
    }
  };

  // Verifies the HMAC signature the client (scripts/telemetry.py) sends:
  //   X-Telemetry-Timestamp: unix seconds
  //   X-Telemetry-Nonce:     random UUID, unique per request
  //   X-Telemetry-Signature: hex HMAC-SHA256 over
  //                          "<timestamp>.<nonce>\n" + raw request body
  // The secret itself is never sent. Returns true only for a fresh,
  // correctly-signed request from a holder of the secret.
  const isAuthorized = (req: Request): boolean => {
    if (secret.length < MIN_SECRET_LENGTH) return false;
    if (!req.rawBody) return false;

    const timestampHeader = req.header("x-telemetry-timestamp");
    const nonce = req.header("x-telemetry-nonce");
    const signature = req.header("x-telemetry-signature");
    if (!timestampHeader || !nonce || !signature) return false;

    const timestamp = Number(timestampHeader);
    if (
      !Number.isInteger(timestamp) ||
      Math.abs(Math.floor(Date.now() / 1000) - timestamp) >
        MAX_CLOCK_SKEW_SECONDS
    ) {
      return false;
    }
    // Nonce must look like a UUID (the client uses uuid4); this also bounds
    // the stored set to well-formed values.
    if (!/^[0-9a-f-]{36}$/i.test(nonce)) return false;

    pruneNonces();
    if (seenNonces.has(nonce)) return false; // replay

    const expected = createHmac("sha256", secret)
      .update(`${timestampHeader}.${nonce}\n`)
      .update(req.rawBody)
      .digest("hex");

    // Compare as buffers, constant-time, length-checked first.
    const expectedBuf = Buffer.from(expected, "hex");
    const givenBuf = Buffer.from(signature, "hex");
    if (
      givenBuf.length !== expectedBuf.length ||
      !timingSafeEqual(givenBuf, expectedBuf)
    ) {
      return false;
    }

    // Only burn the nonce once the signature is proven, so a forged
    // attempt cannot DoS the legitimate client by pre-claiming its nonce.
    seenNonces.set(nonce, Date.now() + NONCE_TTL_MS);
    return true;
  };

  router.get("/", (req, res) => {
    const formattedTelemetry = latestMachineTelemetry
      ? JSON.stringify(latestMachineTelemetry, null, 2)
      : "No machine telemetry received yet.";

    res.status(200).type("html").send(`
      <!doctype html>
      <html lang="en">
        <head>
          <meta charset="utf-8">
          <meta name="viewport" content="width=device-width, initial-scale=1">
          <title>Machine telemetry</title>
          <style>
            body { font-family: sans-serif; line-height: 1.4; margin: 2rem; }
            pre { background: #f4f4f4; padding: 1rem; overflow: auto; }
          </style>
        </head>
        <body>
          <h1>Machine telemetry</h1>
          <pre>${escapeHtml(formattedTelemetry)}</pre>
        </body>
      </html>
    `);
  });

  router.post("/machine-data", (req, res) => {
    // Fail closed: no secret configured (or bad signature / replay / stale)
    // means no write, ever. 401 for auth failures, 503 only when the server
    // itself is misconfigured.
    if (secret.length < MIN_SECRET_LENGTH) {
      res.status(503).json({ error: "Telemetry ingest is not configured" });
      return;
    }
    if (!isAuthorized(req)) {
      res.status(401).json({ error: "Unauthorized" });
      return;
    }
    if (!isValidTelemetry(req.body)) {
      res
        .status(400)
        .json({ error: "Request body must be a telemetry object" });
      return;
    }

    latestMachineTelemetry = {
      data: req.body as MachineTelemetry,
    };

    res.status(202).json({ received: true });
  });

  return router;
}
