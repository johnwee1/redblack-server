import { createServer } from "http";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import express from "express";
import { Server } from "socket.io";
import initializeSocket from "./socket/gameHandlers";
import { keepAlive } from "./cron/keepAlive";
import { createMachineTelemetryRouter } from "./telemetry/machineTelemetry";

// Load a local .env (gitignored) for development only, without a dotenv
// dependency. Real environment variables (e.g. Render's dashboard settings)
// always win, and the telemetry router must be created after this.
try {
  for (const line of readFileSync(join(process.cwd(), ".env"), "utf8").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#") || !trimmed.includes("=")) continue;
    const [key, ...rest] = trimmed.split("=");
    const value = rest.join("=").trim().replace(/^["']|["']$/g, "");
    if (key.trim() && !(key.trim() in process.env)) {
      process.env[key.trim()] = value;
    }
  }
} catch {
  // No .env file -- rely on the real environment (Render sets this).
}

const app = express();
const httpServer = createServer(app);
const io = new Server(httpServer, {
  cors: {
    origin: [
      "http://localhost:5173",
      "http://localhost:5174",
      "https://playredblack.netlify.app",
    ],
    methods: ["GET", "POST"],
    credentials: true,
  },
});

app.use(
  express.json({
    limit: "64kb",
    // Keep the exact bytes for HMAC verification in machineTelemetry.ts;
    // re-serializing req.body could differ from what the client signed.
    verify: (req, _res, buf) => {
      (req as typeof req & { rawBody?: Buffer }).rawBody = Buffer.from(buf);
    },
  }),
);
app.use(createMachineTelemetryRouter());

// app.use(express.static("public"));

initializeSocket(io);

keepAlive();

const PORT = Number(process.env.PORT ?? 3000);
httpServer.listen(PORT, () => {
  console.log(`Server is running on port ${PORT}`);
});
