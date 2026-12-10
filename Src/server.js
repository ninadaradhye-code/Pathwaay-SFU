// Pathwaay SFU: Cloudflare Realtime SFU's HTTPS API, served by mediasoup.
//
// Only Kaenyon's server calls this API (with APP_TOKEN), exactly as it calls
// Cloudflare. Browsers never talk to it; they only send media to the ports in
// the SDP this API returns.
const crypto = require("crypto");
const express = require("express");
const { appId, appToken, port } = require("./config");
const { startWorkers } = require("./mediasoup");
const { ApiError, createSession, getSession, sessionCount } = require("./sessions");

const app = express();
app.disable("x-powered-by");
app.use(express.json({ limit: "2mb" }));

app.get("/", (req, res) => {
  res.json({ status: "ok", service: "Pathwaay SFU", sessions: sessionCount() });
});

const api = express.Router({ mergeParams: true });

const expected = Buffer.from(`Bearer ${appToken}`);
api.use((req, res, next) => {
  const given = Buffer.from(req.get("authorization") || "");
  const ok = given.length === expected.length && crypto.timingSafeEqual(given, expected);
  if (!ok || req.params.appId !== appId) throw new ApiError(401, "unauthorized", "Invalid app id or token.");
  next();
});

const isText = (v, max = 256) => typeof v === "string" && v.length > 0 && v.length <= max;

function tracksFrom(body) {
  const tracks = body?.tracks;
  if (!Array.isArray(tracks) || tracks.length < 1 || tracks.length > 64) {
    throw new ApiError(400, "invalid_request", "tracks must be a list of 1-64 tracks.");
  }
  const location = tracks[0]?.location;
  for (const t of tracks) {
    if (t?.location !== location || (location !== "local" && location !== "remote")) {
      throw new ApiError(400, "invalid_request", 'Every track must have the same location, "local" or "remote".');
    }
    if (!isText(t.trackName)) throw new ApiError(400, "invalid_request", "trackName is required.");
    if (location === "local" && !isText(String(t.mid ?? ""), 64)) throw new ApiError(400, "invalid_request", "Local tracks need a mid.");
    if (location === "remote" && !isText(t.sessionId, 64)) throw new ApiError(400, "invalid_request", "Remote tracks need a sessionId.");
  }
  return { location, tracks };
}

function sdpFrom(body, type) {
  const d = body?.sessionDescription;
  if (d?.type !== type || !isText(d.sdp, 1_000_000)) {
    throw new ApiError(400, "invalid_request", `sessionDescription must be an SDP ${type}.`);
  }
  return d.sdp;
}

api.post("/sessions/new", async (req, res) => {
  const session = await createSession();
  res.status(201).json({ sessionId: session.id });
});

api.post("/sessions/:sessionId/tracks/new", async (req, res) => {
  const session = getSession(req.params.sessionId);
  const { location, tracks } = tracksFrom(req.body);
  const result =
    location === "local"
      ? await session.run(() => session.push(sdpFrom(req.body, "offer"), tracks))
      : await session.run(() => session.pull(tracks));
  res.json(result);
});

api.put("/sessions/:sessionId/renegotiate", async (req, res) => {
  const session = getSession(req.params.sessionId);
  const answer = sdpFrom(req.body, "answer");
  res.json(await session.run(() => session.renegotiate(answer)));
});

api.put("/sessions/:sessionId/tracks/close", async (req, res) => {
  const session = getSession(req.params.sessionId);
  const mids = (req.body?.tracks || []).map((t) => t?.mid);
  if (!mids.length || mids.length > 64 || !mids.every((m) => isText(String(m ?? ""), 64))) {
    throw new ApiError(400, "invalid_request", "tracks must be a list of { mid }.");
  }
  // Without force Cloudflare sends a renegotiation offer; Kaenyon always forces.
  if (req.body.force !== true) throw new ApiError(400, "invalid_request", "Only force: true is supported.");
  res.json(await session.run(() => session.closeTracks(mids)));
});

app.use("/v1/apps/:appId", api);

app.use((req, res) => res.status(404).json({ errorCode: "not_found", errorDescription: "Not found." }));

// eslint-disable-next-line no-unused-vars
app.use((error, req, res, next) => {
  if (error instanceof ApiError) {
    res.status(error.status).json({ errorCode: error.code, errorDescription: error.message });
    return;
  }
  if (error?.type === "entity.parse.failed" || error?.type === "entity.too.large") {
    res.status(400).json({ errorCode: "invalid_request", errorDescription: "Request body is not valid JSON." });
    return;
  }
  console.error(error);
  res.status(500).json({ errorCode: "internal_error", errorDescription: error?.message || "Internal error." });
});

startWorkers()
  .then(() => {
    app.listen(port, "127.0.0.1", () => console.log(`Pathwaay SFU API on http://127.0.0.1:${port}/v1/apps/${appId}`));
  })
  .catch((error) => {
    console.error("Failed to start Pathwaay SFU:", error);
    process.exit(1);
  });
