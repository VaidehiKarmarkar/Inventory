import express, { type Express } from "express";
import cors from "cors";
import pinoHttp from "pino-http";
import session from "express-session";
import connectPgSimple from "connect-pg-simple";
import fs from "node:fs";
import path from "node:path";
import router from "./routes";
import { logger } from "./lib/logger";
import { pool } from "@workspace/db";

const app: Express = express();

app.set("trust proxy", 1);

// Health check routes — mounted BEFORE session & DB middleware so deployment probes return 200 OK instantly
app.get(["/api", "/api/health", "/api/healthz", "/health", "/healthz"], (_req, res) => {
  res.status(200).json({ status: "ok" });
});

const PgSession = connectPgSimple(session);
const sessionStore = new PgSession({
  pool,
  tableName: "session",
  createTableIfMissing: false,
  errorLog: (err) => {
    logger.error({ err }, "PgSession error — database connection may be initializing");
  },
});

sessionStore.on("error", (err) => {
  logger.error({ err }, "PgSession error event captured");
});

app.use(
  pinoHttp({
    logger,
    serializers: {
      req(req) {
        return {
          id: req.id,
          method: req.method,
          url: req.url?.split("?")[0],
        };
      },
      res(res) {
        return {
          statusCode: res.statusCode,
        };
      },
    },
  }),
);

app.use(cors({
  origin: true,
  credentials: true,
}));
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

app.use(
  session({
    store: sessionStore,
    secret: process.env.SESSION_SECRET || "billing-secret-key",
    resave: false,
    saveUninitialized: false,
    cookie: {
      // COOKIE_SECURE=false must win for local HTTP (Docker on localhost).
      // Default secure only in production when COOKIE_SECURE is unset.
      secure:
        process.env.COOKIE_SECURE === "true"
          ? true
          : process.env.COOKIE_SECURE === "false"
            ? false
            : process.env.NODE_ENV === "production",
      httpOnly: true,
      sameSite: "lax",
      maxAge: 7 * 24 * 60 * 60 * 1000, // 7 days
    },
  }),
);

app.use("/api", router);

function getPublicDir(): string {
  if (process.env.STATIC_DIR && fs.existsSync(process.env.STATIC_DIR)) {
    return process.env.STATIC_DIR;
  }

  const candidatePaths = [
    path.resolve(process.cwd(), "artifacts/billing-app/dist/public"),
    path.resolve(__dirname, "../../billing-app/dist/public"),
    path.resolve(__dirname, "../billing-app/dist/public"),
    path.resolve(__dirname, "./billing-app/dist/public"),
    path.resolve(process.cwd(), "resources/app/artifacts/billing-app/dist/public"),
    path.resolve(process.cwd(), "resources/artifacts/billing-app/dist/public"),
  ];

  for (const candidate of candidatePaths) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }

  return candidatePaths[0];
}

const publicDir = getPublicDir();

if (fs.existsSync(publicDir)) {
  app.use(express.static(publicDir, { index: false }));
  app.use((req, res, next) => {
    if (req.method !== "GET" && req.method !== "HEAD") return next();
    if (req.path.startsWith("/api")) return next();
    res.sendFile(path.join(publicDir, "index.html"), (err) => {
      if (err) next(err);
    });
  });
} else {
  logger.warn({ publicDir }, "SPA public directory not found; API-only mode");
}

app.use((err: unknown, req: express.Request, res: express.Response, next: express.NextFunction) => {
  if (res.headersSent) {
    next(err);
    return;
  }

  const errorObj = err as {
    message?: string;
    status?: number;
    statusCode?: number;
    cause?: { message?: string; code?: string };
  };
  const causeDetail = errorObj?.cause?.message || errorObj?.cause?.code;
  const baseMessage = errorObj?.message || "Internal Server Error";
  const message = causeDetail ? `${baseMessage} (${causeDetail})` : baseMessage;
  const status = errorObj?.status || errorObj?.statusCode || 500;

  logger.error({ err, cause: errorObj?.cause, path: req.path }, "Unhandled request error");

  if (req.path.startsWith("/api")) {
    res.status(status).json({ error: message });
    return;
  }
  res.status(status).send(message);
});

export default app;
