const mediasoup = require("mediasoup");

let worker;

async function createMediasoupWorker() {
  worker = await mediasoup.createWorker({
    rtcMinPort: 40000,
    rtcMaxPort: 49999,
  });

  console.log(`mediasoup Worker created: ${worker.pid}`);

  worker.on("died", () => {
    console.error("mediasoup Worker died");
    process.exit(1);
  });

  return worker;
}

async function createRouter() {
  if (!worker) {
    throw new Error("mediasoup Worker has not been created yet");
  }

  const router = await worker.createRouter({
    mediaCodecs: [
      {
        kind: "audio",
        mimeType: "audio/opus",
        clockRate: 48000,
        channels: 2,
      },
      {
        kind: "video",
        mimeType: "video/VP8",
        clockRate: 90000,
        parameters: {},
      },
    ],
  });

  console.log("mediasoup Router created");

  return router;
}

async function createWebRtcTransport(router) {
  if (!router) {
    throw new Error("Router is required");
  }

  const transport = await router.createWebRtcTransport({
    listenIps: [
      {
        ip: "127.0.0.1",
        announcedIp: null,
      },
    ],

    enableUdp: true,
    enableTcp: true,
    preferUdp: true,
  });

  console.log(`WebRTC transport created: ${transport.id}`);

  return transport;
}

module.exports = {
  createMediasoupWorker,
  createRouter,
  createWebRtcTransport,
};