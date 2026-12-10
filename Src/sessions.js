// Sessions with the same behaviour as Cloudflare Realtime SFU sessions.
//
// A session is one browser RTCPeerConnection. `sections` mirrors that
// connection's m-lines in order: each one is a track the browser sends us
// (a producer), a track we send it (a consumer), or a rejected/closed line.
const crypto = require("crypto");
const { nextSlot } = require("./mediasoup");
const sdp = require("./sdp");

const NEVER_CONNECTED_MS = 30 * 60 * 1000;
const DISCONNECTED_MS = 30 * 1000;

const sessions = new Map(); // sessionId -> Session
const published = new Map(); // `${sessionId}/${trackName}` -> { producer, router }
const pipes = new Map(); // `${producerId}/${routerId}` -> Promise

class ApiError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

async function pipeTo(entry, router) {
  if (entry.router === router) return;
  const key = `${entry.producer.id}/${router.id}`;
  if (!pipes.has(key)) {
    const piping = entry.router.pipeToRouter({ producerId: entry.producer.id, router });
    pipes.set(key, piping);
    piping.catch(() => pipes.delete(key)); // let the next pull try again
    entry.producer.observer.once("close", () => pipes.delete(key));
  }
  await pipes.get(key);
}

class Session {
  constructor(slot, transport) {
    this.id = crypto.randomBytes(16).toString("hex");
    this.router = slot.router;
    this.transport = transport;
    this.sections = [];
    this.version = 0; // last SDP we wrote
    this.acked = -1; // last SDP the browser has applied
    this.ourSetup = null; // our DTLS role once negotiated: "active" | "passive"
    this.queue = Promise.resolve();
    this.closed = false;

    this.expireIn(NEVER_CONNECTED_MS);
    transport.on("icestatechange", (state) => {
      if (state === "disconnected") this.expireIn(DISCONNECTED_MS);
      if (state === "connected" || state === "completed") clearTimeout(this.timer);
    });
    transport.on("dtlsstatechange", (state) => {
      if (state === "failed" || state === "closed") this.close();
    });
  }

  // Calls on one session run one at a time, like renegotiations must.
  run(job) {
    const result = this.queue.then(() => {
      if (this.closed) throw new ApiError(404, "session_not_found", "Session not found.");
      return job();
    });
    this.queue = result.catch(() => undefined);
    return result;
  }

  expireIn(ms) {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.close(), ms);
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.timer);
    this.transport.close(); // closes its producers and consumers too
    sessions.delete(this.id);
  }

  async connectDtls(desc) {
    if (this.ourSetup) return;
    const { setup, fingerprints } = sdp.remoteDtls(desc);
    // The browser picks; if it lets us ("actpass") we take the DTLS server side.
    const remoteRole = setup === "passive" ? "server" : "client";
    await this.transport.connect({ dtlsParameters: { role: remoteRole, fingerprints } });
    this.ourSetup = remoteRole === "client" ? "passive" : "active";
  }

  write(type) {
    this.version += 1;
    for (const s of this.sections) if (s.closed && s.closedIn === undefined) s.closedIn = this.version;
    return sdp.write({
      sections: this.sections,
      transport: this.transport,
      setup: type === "offer" && !this.ourSetup ? "actpass" : this.ourSetup,
      version: this.version,
      origin: this.originId || (this.originId = String(Date.now())),
    });
  }

  closeSection(s) {
    if (s.closed) return;
    s.closed = true;
    // Like mediasoup-client: reject the line (port 0) so it can be recycled, but
    // never the first one, which the browser uses to tag the BUNDLE group.
    s.media = this.sections[0] === s ? { ...s.media, direction: "inactive" } : sdp.closedSection(s.media);
    (s.producer || s.consumer)?.close();
  }

  // A recycled line needs a mid the connection has never used.
  newMid() {
    this.usedMids ??= new Set();
    for (const s of this.sections) this.usedMids.add(s.mid);
    let n = this.sections.length;
    while (this.usedMids.has(String(n))) n += 1;
    this.usedMids.add(String(n));
    return String(n);
  }

  /** tracks/new with location "local": the browser's offer publishes its tracks. */
  async push(offerSdp, tracks) {
    const offer = sdp.parse(offerSdp);
    const wanted = new Map(tracks.map((t) => [String(t.mid), t.trackName]));
    for (const mid of wanted.keys()) {
      if (!offer.media.some((m) => String(m.mid) === mid)) throw new ApiError(400, "invalid_request", `mid ${mid} is not in the offer.`);
      if (this.sections.some((s) => s.mid === mid)) throw new ApiError(400, "invalid_request", `mid ${mid} is already negotiated.`);
    }
    for (const name of wanted.values()) {
      if (published.has(`${this.id}/${name}`)) throw new ApiError(400, "invalid_request", `Track ${name} is already published.`);
    }
    await this.connectDtls(offer);

    for (let i = 0; i < offer.media.length; i++) {
      const m = offer.media[i];
      const mid = String(m.mid);
      const existing = this.sections[i];
      if (existing?.mid === mid) continue; // already negotiated
      if (existing) this.closeSection(existing); // the browser recycled this line

      const trackName = wanted.get(mid);
      if (!trackName || m.port === 0 || (m.type !== "audio" && m.type !== "video")) {
        this.sections[i] = { mid, kind: m.type, media: sdp.rejectedSection(m), closed: true };
        continue;
      }
      let built;
      try {
        built = sdp.producerSection(m, this.router);
      } catch (e) {
        if (e instanceof sdp.SdpError) throw new ApiError(400, "invalid_request", e.message);
        throw e;
      }
      const producer = await this.transport.produce({ kind: m.type, rtpParameters: built.rtpParameters, appData: { trackName } });
      const key = `${this.id}/${trackName}`;
      published.set(key, { producer, router: this.router });
      producer.observer.once("close", () => published.delete(key));
      this.sections[i] = { mid, kind: m.type, media: built.media, producer };
    }

    const answer = this.write("answer");
    this.acked = this.version;
    return {
      requiresImmediateRenegotiation: false,
      sessionDescription: { type: "answer", sdp: answer },
      tracks: tracks.map((t) => ({ mid: String(t.mid), trackName: t.trackName })),
    };
  }

  /** tracks/new with location "remote": subscribe to other sessions' tracks. */
  async pull(tracks) {
    const results = [];
    let added = 0;
    for (const t of tracks) {
      const entry = published.get(`${t.sessionId}/${t.trackName}`);
      if (!entry) {
        results.push({ trackName: t.trackName, sessionId: t.sessionId, errorCode: "not_found", errorDescription: "Track not found." });
        continue;
      }
      await pipeTo(entry, this.router);
      // Recycle a line the browser has already seen rejected, so paging through
      // a big classroom does not grow the connection forever.
      let index = this.sections.findIndex(
        (s) => s.closed && s.media.port === 0 && s.kind === entry.producer.kind && s.closedIn !== undefined && s.closedIn <= this.acked,
      );
      if (index < 0) index = this.sections.length;
      const mid = this.newMid();

      const rid = t.simulcast?.preferredRid;
      const spatialLayer = rid ? entry.producer.rtpParameters.encodings.findIndex((e) => e.rid === rid) : -1;
      const consumer = await this.transport.consume({
        producerId: entry.producer.id,
        rtpCapabilities: sdp.consumerCapabilities(this.router),
        paused: true,
        // mediasoup stamps this mid on every packet; browsers route packets by it.
        mid,
        ...(spatialLayer >= 0 ? { preferredLayers: { spatialLayer } } : {}),
      });
      const section = {
        mid,
        kind: consumer.kind,
        // msid ids must be unique per connection; track names repeat across sessions.
        media: sdp.consumerSection(mid, consumer, t.sessionId, consumer.id),
        consumer,
        pending: true,
      };
      this.sections[index] = section;
      // The track's owner left or closed it: stop sending, like Cloudflare does.
      consumer.observer.once("close", () => this.closeSection(section));
      if (consumer.kind === "video" && !this.sections.some((s) => s.mid === "probator")) {
        this.sections.push({ mid: "probator", kind: "video", media: sdp.probatorSection(consumer) });
      }
      results.push({ mid, trackName: t.trackName, sessionId: t.sessionId });
      added += 1;
    }
    if (!added) return { requiresImmediateRenegotiation: false, tracks: results };
    return {
      requiresImmediateRenegotiation: true,
      sessionDescription: { type: "offer", sdp: this.write("offer") },
      tracks: results,
    };
  }

  /** The browser's answer to our last offer. */
  async renegotiate(answerSdp) {
    const answer = sdp.parse(answerSdp);
    await this.connectDtls(answer);
    this.acked = this.version;
    for (const s of this.sections) {
      if (!s.pending) continue;
      s.pending = false;
      const m = answer.media.find((x) => String(x.mid) === s.mid);
      if (!m || m.port === 0) this.closeSection(s);
      else if (!s.closed) await s.consumer.resume();
    }
    return {};
  }

  /** tracks/close with force: stop the tracks now, without renegotiating. */
  closeTracks(mids) {
    return {
      requiresImmediateRenegotiation: false,
      tracks: mids.map((mid) => {
        const s = this.sections.find((x) => x.mid === String(mid));
        if (!s) return { mid, errorCode: "not_found", errorDescription: "No track with this mid." };
        this.closeSection(s);
        return { mid };
      }),
    };
  }
}

async function createSession() {
  const slot = nextSlot();
  const transport = await slot.router.createWebRtcTransport({
    webRtcServer: slot.webRtcServer,
    enableUdp: true,
    enableTcp: true,
    preferUdp: true,
  });
  const session = new Session(slot, transport);
  sessions.set(session.id, session);
  return session;
}

function getSession(id) {
  const session = sessions.get(id);
  if (!session) throw new ApiError(404, "session_not_found", "Session not found.");
  return session;
}

module.exports = { ApiError, createSession, getSession, sessionCount: () => sessions.size };
