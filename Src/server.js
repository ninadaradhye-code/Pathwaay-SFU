const {
  createRoom,
  getRoom,
  deleteRoom,
  getRooms,
} = require("./rooms");

const {
  createMediasoupWorker,
  createRouter,
  createWebRtcTransport,
} = require("./mediasoup");

const express = require("express");
const http = require("http");
const https = require("https");
const fs = require("fs");
const path = require("path");
const { Server } = require("socket.io");
const {
  lanIp,
  port: PORT,
  clientPort,
  httpsEnabled,
  certificateDirectory,
} = require("./config");

const app = express();
const protocol = httpsEnabled ? "https" : "http";
const server = httpsEnabled
  ? https.createServer({
      key: fs.readFileSync(path.join(certificateDirectory, "lan-key.pem")),
      cert: fs.readFileSync(path.join(certificateDirectory, "lan.pem")),
    }, app)
  : http.createServer(app);

const allowedOrigins = new Set([
  `${protocol}://localhost:${clientPort}`,
  ...(lanIp ? [`${protocol}://${lanIp}:${clientPort}`] : []),
]);

const io = new Server(server, {
  cors: {
    origin(origin, callback) {
      if (!origin || allowedOrigins.has(origin)) return callback(null, true);
      return callback(new Error(`Origin ${origin} is not allowed`));
    },
    credentials: false,
  },
});

let router;

app.get("/", (req, res) => {
  res.json({
    status: "ok",
    service: "Pathwaay SFU",
  });
});

io.on("connection", (socket) => {
  console.log(`Client connected: ${socket.id}`);

  // =========================================================
  // JOIN ROOM
  // =========================================================

  socket.on("joinRoom", ({ roomId }, callback) => {
    try {
      if (!router) {
        throw new Error("SFU router is not ready");
      }

      if (!roomId) {
        throw new Error("roomId is required");
      }

      let room = getRoom(roomId);

      if (!room) {
        room = createRoom(roomId, router);
      }

      // Prevent duplicate join
      if (room.peers.has(socket.id)) {
        throw new Error("Socket is already in this room");
      }

      // Save peer
      room.peers.set(socket.id, {
        socketId: socket.id,
        transports: [],
        producers: [],
        consumers: [],
      });

      socket.join(roomId);

      // Get producers that already exist in the room.
      // This is important for users who join after someone
      // has already started their camera/microphone.
      const existingProducers = [];

      for (const [peerSocketId, peer] of room.peers) {
        if (peerSocketId === socket.id) {
          continue;
        }

        for (const producer of peer.producers) {
          if (!producer.closed) {
            existingProducers.push({
              producerId: producer.id,
              socketId: peerSocketId,
              kind: producer.kind,
            });
          }
        }
      }

      console.log(
        `Socket ${socket.id} joined room ${roomId}`
      );

      callback({
        success: true,
        roomId,
        rtpCapabilities: router.rtpCapabilities,
        existingProducers,
      });
    } catch (error) {
      console.error("joinRoom error:", error);

      callback({
        success: false,
        error: error.message,
      });
    }
  });

  // =========================================================
  // CREATE WEBRTC TRANSPORT
  // =========================================================

  socket.on(
    "createWebRtcTransport",
    async ({ roomId, direction }, callback) => {
      try {
        if (!router) {
          throw new Error("SFU router is not ready");
        }

        if (!roomId) {
          throw new Error("roomId is required");
        }

        if (direction !== "send" && direction !== "recv") {
          throw new Error(
            'direction must be either "send" or "recv"'
          );
        }

        const room = getRoom(roomId);

        if (!room) {
          throw new Error("Room does not exist");
        }

        const peer = room.peers.get(socket.id);

        if (!peer) {
          throw new Error(
            "Socket is not a member of this room"
          );
        }

        const transport = await createWebRtcTransport(router);

        peer.transports.push({
          transport,
          direction,
        });

        transport.on("dtlsstatechange", (dtlsState) => {
          if (dtlsState === "closed") {
            transport.close();
          }
        });

        transport.on("close", () => {
          console.log(
            `Transport closed: ${transport.id}`
          );
        });

        console.log(
          `Created ${direction} transport ${transport.id} for socket ${socket.id}`
        );

        callback({
          success: true,
          transport: {
            id: transport.id,
            iceParameters: transport.iceParameters,
            iceCandidates: transport.iceCandidates,
            dtlsParameters: transport.dtlsParameters,
          },
        });
      } catch (error) {
        console.error(
          "createWebRtcTransport error:",
          error
        );

        callback({
          success: false,
          error: error.message,
        });
      }
    }
  );

  // =========================================================
  // CONNECT WEBRTC TRANSPORT
  // =========================================================

  socket.on(
    "connectWebRtcTransport",
    async (
      { roomId, transportId, dtlsParameters },
      callback
    ) => {
      try {
        if (!roomId) {
          throw new Error("roomId is required");
        }

        if (!transportId) {
          throw new Error("transportId is required");
        }

        if (!dtlsParameters) {
          throw new Error(
            "dtlsParameters are required"
          );
        }

        const room = getRoom(roomId);

        if (!room) {
          throw new Error("Room does not exist");
        }

        const peer = room.peers.get(socket.id);

        if (!peer) {
          throw new Error(
            "Socket is not a member of this room"
          );
        }

        const transportEntry = peer.transports.find(
          (item) => item.transport.id === transportId
        );

        if (!transportEntry) {
          throw new Error("Transport not found");
        }

        await transportEntry.transport.connect({
          dtlsParameters,
        });

        console.log(
          `Transport connected: ${transportId} (${transportEntry.direction})`
        );

        callback({
          success: true,
        });
      } catch (error) {
        console.error(
          "connectWebRtcTransport error:",
          error
        );

        callback({
          success: false,
          error: error.message,
        });
      }
    }
  );

  // =========================================================
  // PRODUCE AUDIO / VIDEO
  // =========================================================

  socket.on(
    "produce",
    async (
      {
        roomId,
        transportId,
        kind,
        rtpParameters,
        appData,
      },
      callback
    ) => {
      try {
        if (!roomId) {
          throw new Error("roomId is required");
        }

        if (!transportId) {
          throw new Error("transportId is required");
        }

        if (!kind) {
          throw new Error("kind is required");
        }

        if (!rtpParameters) {
          throw new Error(
            "rtpParameters are required"
          );
        }

        const room = getRoom(roomId);

        if (!room) {
          throw new Error("Room does not exist");
        }

        const peer = room.peers.get(socket.id);

        if (!peer) {
          throw new Error(
            "Socket is not a member of this room"
          );
        }

        const transportEntry = peer.transports.find(
          (item) => item.transport.id === transportId
        );

        if (!transportEntry) {
          throw new Error("Transport not found");
        }

        // Producers must use a SEND transport.
        if (transportEntry.direction !== "send") {
          throw new Error(
            "Producer must use a send transport"
          );
        }

        const producer =
          await transportEntry.transport.produce({
            kind,
            rtpParameters,
            appData,
          });

        peer.producers.push(producer);

        producer.on("transportclose", () => {
          console.log(
            `Producer transport closed: ${producer.id}`
          );

          producer.close();
        });

        producer.on("close", () => {
          console.log(
            `Producer closed: ${producer.id}`
          );
        });

        console.log(
          `Producer created: ${producer.id} (${kind})`
        );

        callback({
          success: true,
          producerId: producer.id,
        });

        // Notify everyone else in the room.
        socket.to(roomId).emit("newProducer", {
          producerId: producer.id,
          socketId: socket.id,
          kind,
        });
      } catch (error) {
        console.error("produce error:", error);

        callback({
          success: false,
          error: error.message,
        });
      }
    }
  );

  // =========================================================
  // CONSUME
  // =========================================================

  socket.on(
    "consume",
    async (
      {
        roomId,
        transportId,
        producerId,
        rtpCapabilities,
      },
      callback
    ) => {
      try {
        if (!roomId) {
          throw new Error("roomId is required");
        }

        if (!transportId) {
          throw new Error("transportId is required");
        }

        if (!producerId) {
          throw new Error("producerId is required");
        }

        if (!rtpCapabilities) {
          throw new Error(
            "rtpCapabilities are required"
          );
        }

        const room = getRoom(roomId);

        if (!room) {
          throw new Error("Room does not exist");
        }

        const peer = room.peers.get(socket.id);

        if (!peer) {
          throw new Error(
            "Socket is not a member of this room"
          );
        }

        // Find the receiving transport.
        const transportEntry = peer.transports.find(
          (item) => item.transport.id === transportId
        );

        if (!transportEntry) {
          throw new Error("Transport not found");
        }

        // Consumers must use a RECV transport.
        if (transportEntry.direction !== "recv") {
          throw new Error(
            "Consumer must use a recv transport"
          );
        }

        // Find the producer.
        let producer;

        for (const otherPeer of room.peers.values()) {
          const foundProducer =
            otherPeer.producers.find(
              (item) => item.id === producerId
            );

          if (foundProducer) {
            producer = foundProducer;
            break;
          }
        }

        if (!producer) {
          throw new Error("Producer not found");
        }

        // Check whether this client can consume
        // the producer with its RTP capabilities.
        const canConsume = router.canConsume({
          producerId: producer.id,
          rtpCapabilities,
        });

        if (!canConsume) {
          throw new Error(
            "Client cannot consume this producer"
          );
        }

        // Create the mediasoup Consumer.
        const consumer =
          await transportEntry.transport.consume({
            producerId: producer.id,
            rtpCapabilities,
            paused: true,
          });

        peer.consumers.push(consumer);

        consumer.on("transportclose", () => {
          console.log(
            `Consumer transport closed: ${consumer.id}`
          );

          consumer.close();
        });

        consumer.on("producerclose", () => {
          console.log(
            `Producer closed for consumer: ${consumer.id}`
          );

          consumer.close();

          socket.emit("consumerClosed", {
            consumerId: consumer.id,
            producerId: producer.id,
          });
        });

        console.log(
          `Consumer created: ${consumer.id} for producer ${producer.id}`
        );

        callback({
          success: true,
          consumer: {
            id: consumer.id,
            producerId: producer.id,
            kind: consumer.kind,
            rtpParameters: consumer.rtpParameters,
            type: consumer.type,
          },
        });
      } catch (error) {
        console.error("consume error:", error);

        callback({
          success: false,
          error: error.message,
        });
      }
    }
  );

  // =========================================================
  // RESUME CONSUMER
  // =========================================================

  socket.on(
    "resumeConsumer",
    async (
      { roomId, consumerId },
      callback
    ) => {
      try {
        if (!roomId) {
          throw new Error("roomId is required");
        }

        if (!consumerId) {
          throw new Error("consumerId is required");
        }

        const room = getRoom(roomId);

        if (!room) {
          throw new Error("Room does not exist");
        }

        const peer = room.peers.get(socket.id);

        if (!peer) {
          throw new Error(
            "Socket is not a member of this room"
          );
        }

        const consumer = peer.consumers.find(
          (item) => item.id === consumerId
        );

        if (!consumer) {
          throw new Error("Consumer not found");
        }

        await consumer.resume();

        console.log(
          `Consumer resumed: ${consumer.id}`
        );

        callback({
          success: true,
        });
      } catch (error) {
        console.error(
          "resumeConsumer error:",
          error
        );

        callback({
          success: false,
          error: error.message,
        });
      }
    }
  );

  // =========================================================
  // DISCONNECT
  // =========================================================

  socket.on("disconnect", () => {
    console.log(
      `Client disconnected: ${socket.id}`
    );

    const rooms = getRooms();

    for (const [roomId, room] of rooms) {
      const peer = room.peers.get(socket.id);

      if (!peer) {
        continue;
      }

      // Close consumers.
      for (const consumer of peer.consumers) {
        consumer.close();
      }

      // Close producers.
      for (const producer of peer.producers) {
        producer.close();
      }

      // Close transports.
      for (const transportEntry of peer.transports) {
        transportEntry.transport.close();
      }

      room.peers.delete(socket.id);

      socket.to(roomId).emit("peerLeft", {
        socketId: socket.id,
      });

      console.log(
        `Socket ${socket.id} left room ${roomId}`
      );

      deleteRoom(roomId);
    }
  });
});

// =========================================================
// START SERVER
// =========================================================

async function startServer() {
  try {
    await createMediasoupWorker();

    router = await createRouter();

    server.once("error", (error) => {
      console.error(`Failed to listen on ${protocol}://0.0.0.0:${PORT}:`, error.message);
      process.exit(1);
    });

    server.listen(PORT, "0.0.0.0", () => {
      console.log(
        `Pathwaay SFU server running at ${protocol}://0.0.0.0:${PORT}`
      );
      if (lanIp) console.log(`LAN SFU URL: ${protocol}://${lanIp}:${PORT}`);
    });
  } catch (error) {
    console.error(
      "Failed to start Pathwaay SFU:",
      error
    );

    process.exit(1);
  }
}

startServer();
