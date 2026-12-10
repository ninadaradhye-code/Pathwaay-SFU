const mediasoup = require("mediasoup");
const { announcedIp, rtcPort, workers: workerCount } = require("./config");

// Payload types match what browsers already use (Chrome, Edge, Safari: opus 111,
// VP8 96). Tracks a browser sends and tracks it receives share one connection,
// so the numbers must not clash.
const mediaCodecs = [
  { kind: "audio", mimeType: "audio/opus", clockRate: 48000, channels: 2, preferredPayloadType: 111 },
  { kind: "video", mimeType: "video/VP8", clockRate: 90000, parameters: {}, preferredPayloadType: 96 },
];

// One worker (one CPU core) per entry. Sessions are spread across them; a track
// published on one worker is piped to another when someone there pulls it.
const slots = [];
let next = 0;

async function startWorkers() {
  if (!announcedIp) throw new Error("No IP address to announce. Set ANNOUNCED_IP in .env.");

  for (let i = 0; i < workerCount; i++) {
    const worker = await mediasoup.createWorker();
    worker.on("died", () => {
      console.error(`mediasoup worker ${worker.pid} died; exiting so the service manager restarts us`);
      process.exit(1);
    });
    const webRtcServer = await worker.createWebRtcServer({
      listenInfos: [
        { protocol: "udp", ip: "0.0.0.0", announcedAddress: announcedIp, port: rtcPort + i },
        { protocol: "tcp", ip: "0.0.0.0", announcedAddress: announcedIp, port: rtcPort + i },
      ],
    });
    const router = await worker.createRouter({ mediaCodecs });
    slots.push({ router, webRtcServer });
  }
  console.log(`${slots.length} mediasoup worker(s) on UDP/TCP ${rtcPort}-${rtcPort + slots.length - 1}, announcing ${announcedIp}`);
}

function nextSlot() {
  const slot = slots[next];
  next = (next + 1) % slots.length;
  return slot;
}

module.exports = { startWorkers, nextSlot };
