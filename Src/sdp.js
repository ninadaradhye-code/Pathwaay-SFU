// Translates between browser SDP and mediasoup parameters, so the SFU can offer
// Cloudflare Realtime's SDP-based API while mediasoup does the forwarding.
//
// One browser connection carries both the tracks it sends and the tracks it
// receives (that is how Cloudflare's API works). Inside one connection an RTP
// header extension id must mean the same thing everywhere, but mediasoup always
// sends with its own ids while browsers pick theirs. So tracks we send use a
// small fixed set of mediasoup's extensions, and when answering a browser we
// decline any of its extensions whose id would clash with that set.
const sdpTransform = require("sdp-transform");

const SEND_EXTENSIONS = new Set([
  "urn:ietf:params:rtp-hdrext:sdes:mid",
  "http://www.ietf.org/id/draft-holmer-rmcat-transport-wide-cc-extensions-01",
  "urn:ietf:params:rtp-hdrext:ssrc-audio-level",
  "urn:3gpp:video-orientation",
]);
const FEEDBACK_TYPES = new Set(["nack", "ccm", "goog-remb", "transport-cc"]);
// Cloudflare's simulcast naming; mediasoup wants layers ordered lowest first.
const RID_ORDER = ["q", "h", "f"];

class SdpError extends Error {}

function consumerCapabilities(router) {
  const caps = router.rtpCapabilities;
  return { codecs: caps.codecs, headerExtensions: caps.headerExtensions.filter((e) => SEND_EXTENSIONS.has(e.uri)) };
}

function offeredCodecs(m) {
  const codecs = new Map();
  for (const r of m.rtp || []) {
    codecs.set(r.payload, {
      mimeType: `${m.type}/${r.codec}`,
      payloadType: r.payload,
      clockRate: r.rate,
      ...(r.encoding ? { channels: Number(r.encoding) } : {}),
      parameters: {},
      rtcpFeedback: [],
    });
  }
  for (const f of m.fmtp || []) {
    const codec = codecs.get(f.payload);
    if (codec) codec.parameters = sdpTransform.parseParams(f.config);
  }
  for (const fb of m.rtcpFb || []) {
    if (!FEEDBACK_TYPES.has(fb.type)) continue;
    const feedback = { type: fb.type, parameter: fb.subtype || "" };
    const targets = fb.payload === "*" ? [...codecs.values()] : [codecs.get(Number(fb.payload))];
    for (const codec of targets) if (codec && !/\/rtx$/i.test(codec.mimeType)) codec.rtcpFeedback.push(feedback);
  }
  return [...codecs.values()];
}

// Does `pt` already mean a different codec on tracks we send?
function clashes(router, codec) {
  const ours = router.rtpCapabilities.codecs.find((c) => c.preferredPayloadType === codec.payloadType);
  if (!ours) return false;
  if (ours.mimeType.toLowerCase() !== codec.mimeType.toLowerCase()) return true;
  return ours.parameters.apt !== undefined && ours.parameters.apt !== codec.parameters.apt;
}

function chooseCodecs(m, router) {
  const offered = offeredCodecs(m);
  const media = offered.find((c) =>
    router.rtpCapabilities.codecs.some(
      (r) => r.kind === m.type && !/\/rtx$/i.test(r.mimeType) && r.mimeType.toLowerCase() === c.mimeType.toLowerCase() && r.clockRate === c.clockRate,
    ),
  );
  if (!media) throw new SdpError(`No supported ${m.type} codec offered (need ${m.type === "audio" ? "opus" : "VP8"}).`);
  if (clashes(router, media)) throw new SdpError(`Payload type ${media.payloadType} clashes with the SFU's codec numbering.`);
  const rtx = offered.find((c) => /\/rtx$/i.test(c.mimeType) && Number(c.parameters.apt) === media.payloadType);
  return rtx && !clashes(router, rtx) ? [media, rtx] : [media];
}

function acceptedExtensions(m, router) {
  const supported = router.rtpCapabilities.headerExtensions.filter((e) => e.kind === m.type);
  const reserved = consumerCapabilities(router).headerExtensions;
  return (m.ext || [])
    .filter((e) => !e["encrypt-uri"] && supported.some((s) => s.uri === e.uri))
    .filter((e) => !reserved.some((r) => r.preferredId === e.value && r.uri !== e.uri))
    .map((e) => ({ uri: e.uri, id: e.value }));
}

function encodings(m) {
  const rids = (m.rids || []).filter((r) => r.direction === "send").map((r) => String(r.id));
  if (rids.length) {
    const rank = (rid) => (RID_ORDER.includes(rid) ? RID_ORDER.indexOf(rid) : RID_ORDER.length);
    return [...rids].sort((a, b) => rank(a) - rank(b)).map((rid) => ({ rid }));
  }
  const ssrcs = [...new Set((m.ssrcs || []).map((s) => s.id))];
  if (!ssrcs.length) throw new SdpError(`m-line ${m.mid} has neither a=ssrc nor a=rid lines.`);
  const fid = (m.ssrcGroups || []).find((g) => g.semantics === "FID");
  const [ssrc, rtxSsrc] = fid ? fid.ssrcs.split(/\s+/).map(Number) : [ssrcs[0]];
  return [{ ssrc, ...(rtxSsrc ? { rtx: { ssrc: rtxSsrc } } : {}) }];
}

function codecLines(codecs) {
  const rtp = [];
  const fmtp = [];
  const rtcpFb = [];
  for (const c of codecs) {
    rtp.push({ payload: c.payloadType, codec: c.mimeType.split("/")[1], rate: c.clockRate, ...(c.channels > 1 ? { encoding: c.channels } : {}) });
    const config = Object.entries(c.parameters || {}).map(([k, v]) => `${k}=${v}`).join(";");
    if (config) fmtp.push({ payload: c.payloadType, config });
    for (const fb of c.rtcpFeedback || []) rtcpFb.push({ payload: c.payloadType, type: fb.type, ...(fb.parameter ? { subtype: fb.parameter } : {}) });
  }
  return { rtp, fmtp, rtcpFb, payloads: codecs.map((c) => c.payloadType).join(" ") };
}

function baseSection(type, mid, protocol = "UDP/TLS/RTP/SAVPF") {
  return { type, port: 7, protocol, connection: { version: 4, ip: "127.0.0.1" }, mid: String(mid), rtcpMux: "rtcp-mux", rtcpRsize: "rtcp-rsize" };
}

/** A browser m-line that sends to us: mediasoup producer parameters plus our answer section. */
function producerSection(m, router) {
  const codecs = chooseCodecs(m, router);
  const headerExtensions = acceptedExtensions(m, router);
  const cname = (m.ssrcs || []).find((s) => s.attribute === "cname")?.value;
  const rtpParameters = {
    mid: String(m.mid),
    codecs,
    headerExtensions,
    encodings: encodings(m),
    rtcp: { ...(cname ? { cname } : {}), reducedSize: true },
  };
  const media = {
    ...baseSection(m.type, m.mid, m.protocol),
    direction: m.direction === "inactive" ? "inactive" : "recvonly",
    ...codecLines(codecs),
    ext: headerExtensions.map((e) => ({ value: e.id, uri: e.uri })),
    ...(m.extmapAllowMixed ? { extmapAllowMixed: "extmap-allow-mixed" } : {}),
  };
  const rids = (m.rids || []).filter((r) => r.direction === "send");
  if (m.simulcast && rids.length) {
    media.rids = rids.map((r) => ({ id: r.id, direction: "recv" }));
    media.simulcast = { dir1: "recv", list1: m.simulcast.list1 };
  }
  return { rtpParameters, media };
}

/** A track we send to the browser, as an offer section. */
function consumerSection(mid, consumer, streamId, trackId) {
  const p = consumer.rtpParameters;
  const { ssrc } = p.encodings[0];
  const rtxSsrc = p.encodings[0].rtx?.ssrc;
  const cname = p.rtcp.cname || "pathwaay";
  const ssrcLines = (id) => [
    { id, attribute: "cname", value: cname },
    { id, attribute: "msid", value: `${streamId} ${trackId}` },
  ];
  return {
    ...baseSection(consumer.kind, mid),
    direction: "sendonly",
    ...codecLines(p.codecs),
    ext: p.headerExtensions.map((e) => ({ value: e.id, uri: e.uri })),
    extmapAllowMixed: "extmap-allow-mixed",
    msid: [{ id: streamId, appdata: trackId }],
    ssrcs: [...ssrcLines(ssrc), ...(rtxSsrc ? ssrcLines(rtxSsrc) : [])],
    ssrcGroups: rtxSsrc ? [{ semantics: "FID", ssrcs: `${ssrc} ${rtxSsrc}` }] : [],
  };
}

/**
 * mediasoup probes bandwidth with packets on SSRC 1234 / payload type 127 / mid
 * "probator". Unless the browser knows that stream it drops them, mediasoup
 * reads that as loss and its bandwidth estimate collapses. mediasoup-client
 * declares the same line.
 */
function probatorSection(videoConsumer) {
  const p = videoConsumer.rtpParameters;
  // Keeps the codec's feedback types: without transport-cc here the browser
  // does not acknowledge the probes either.
  const codec = { ...p.codecs[0], payloadType: 127 };
  return {
    ...baseSection("video", "probator"),
    direction: "sendonly",
    ...codecLines([codec]),
    ext: p.headerExtensions.map((e) => ({ value: e.id, uri: e.uri })),
    extmapAllowMixed: "extmap-allow-mixed",
    msid: [{ id: "probator", appdata: "probator" }],
    ssrcs: [{ id: 1234, attribute: "cname", value: "probator" }, { id: 1234, attribute: "msid", value: "probator probator" }],
  };
}

/** An m-line we refuse (port 0). */
function rejectedSection(m) {
  return { ...baseSection(m.type, m.mid, m.protocol), port: 0, direction: "inactive", ...codecLines(offeredCodecs(m).slice(0, 1)) };
}

/** A section we have stopped: port 0, so the browser can later recycle the line. */
function closedSection(media) {
  const first = media.rtp[0];
  return { ...baseSection(media.type, media.mid, media.protocol), port: 0, direction: "inactive", rtp: [first], fmtp: [], rtcpFb: [], payloads: String(first.payload) };
}

/** DTLS details the browser put in its offer or answer. */
function remoteDtls(desc) {
  const m = (desc.media || []).find((x) => x.port !== 0) || {};
  const setup = desc.setup || m.setup;
  const fp = desc.fingerprint || m.fingerprint;
  if (!setup || !fp) throw new SdpError("SDP has no a=setup or a=fingerprint.");
  return { setup, fingerprints: [{ algorithm: fp.type, value: fp.hash }] };
}

/** A full session description for the given sections. */
function write({ sections, transport, setup, version, origin }) {
  const fingerprint = transport.dtlsParameters.fingerprints.find((f) => f.algorithm === "sha-256");
  const ice = {
    iceUfrag: transport.iceParameters.usernameFragment,
    icePwd: transport.iceParameters.password,
    iceOptions: "renomination",
    candidates: transport.iceCandidates.map((c) => ({
      foundation: c.foundation,
      component: 1,
      transport: c.protocol,
      priority: c.priority,
      ip: c.address ?? c.ip,
      port: c.port,
      type: c.type,
      ...(c.tcpType ? { tcptype: c.tcpType } : {}),
    })),
    endOfCandidates: "end-of-candidates",
    setup,
    fingerprint: { type: fingerprint.algorithm, hash: fingerprint.value },
  };
  const media = sections.map((s) => (s.media.port === 0 ? s.media : { ...s.media, ...ice }));
  return sdpTransform.write({
    version: 0,
    origin: { username: "pathwaay-sfu", sessionId: origin, sessionVersion: version, netType: "IN", ipVer: 4, address: "0.0.0.0" },
    name: "-",
    timing: { start: 0, stop: 0 },
    icelite: "ice-lite",
    groups: [{ type: "BUNDLE", mids: media.filter((m) => m.port !== 0).map((m) => m.mid).join(" ") }],
    msidSemantic: { semantic: "WMS", token: "*" },
    media,
  });
}

module.exports = {
  SdpError,
  parse: sdpTransform.parse,
  consumerCapabilities,
  producerSection,
  consumerSection,
  probatorSection,
  rejectedSection,
  closedSection,
  remoteDtls,
  write,
};
