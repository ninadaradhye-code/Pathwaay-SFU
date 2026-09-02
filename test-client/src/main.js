import { io } from "socket.io-client";
import * as mediasoupClient from "mediasoup-client";

const socket = io("http://localhost:3000");

const roomIdInput = document.getElementById("roomId");
const joinButton = document.getElementById("joinButton");
const localVideo = document.getElementById("localVideo");
const remoteVideos = document.getElementById("remoteVideos");
const statusElement = document.getElementById("status");

let device;
let sendTransport;
let recvTransport;
let localStream;

const consumers = new Map();

function setStatus(message) {
  console.log(message);
  statusElement.textContent = message;
}

function request(event, data) {
  return new Promise((resolve, reject) => {
    socket.emit(event, data, (response) => {
      if (!response?.success) {
        reject(
          new Error(
            response?.error || `${event} failed`
          )
        );
        return;
      }

      resolve(response);
    });
  });
}

// =========================================================
// JOIN ROOM
// =========================================================

async function joinRoom() {
  try {
    joinButton.disabled = true;

    const roomId = roomIdInput.value.trim();

    if (!roomId) {
      throw new Error("Enter a room ID");
    }

    setStatus("Requesting camera and microphone...");

    localStream =
      await navigator.mediaDevices.getUserMedia({
        audio: true,
        video: true,
      });

    localVideo.srcObject = localStream;

    setStatus("Joining SFU room...");

    const joinResponse = await request("joinRoom", {
      roomId,
    });

    setStatus("Loading mediasoup device...");

    device = new mediasoupClient.Device();

    await device.load({
      routerRtpCapabilities:
        joinResponse.rtpCapabilities,
    });

    setStatus("Creating send transport...");

    const sendResponse = await request(
      "createWebRtcTransport",
      {
        roomId,
        direction: "send",
      }
    );

    sendTransport =
      device.createSendTransport(
        sendResponse.transport
      );

    sendTransport.on(
      "connect",
      async (
        { dtlsParameters },
        callback,
        errback
      ) => {
        try {
          await request(
            "connectWebRtcTransport",
            {
              roomId,
              transportId: sendTransport.id,
              dtlsParameters,
            }
          );

          callback();
        } catch (error) {
          errback(error);
        }
      }
    );

    sendTransport.on(
      "produce",
      async (
        {
          kind,
          rtpParameters,
          appData,
        },
        callback,
        errback
      ) => {
        try {
          const response = await request("produce", {
            roomId,
            transportId: sendTransport.id,
            kind,
            rtpParameters,
            appData,
          });

          callback({
            id: response.producerId,
          });
        } catch (error) {
          errback(error);
        }
      }
    );

    setStatus("Creating receive transport...");

    const recvResponse = await request(
      "createWebRtcTransport",
      {
        roomId,
        direction: "recv",
      }
    );

    recvTransport =
      device.createRecvTransport(
        recvResponse.transport
      );

    recvTransport.on(
      "connect",
      async (
        { dtlsParameters },
        callback,
        errback
      ) => {
        try {
          await request(
            "connectWebRtcTransport",
            {
              roomId,
              transportId: recvTransport.id,
              dtlsParameters,
            }
          );

          callback();
        } catch (error) {
          errback(error);
        }
      }
    );

    setStatus("Publishing local media...");

    for (const track of localStream.getTracks()) {
      await sendTransport.produce({
        track,
      });
    }

    // Consume producers that already existed
    // before this client joined.
    for (const producer of joinResponse.existingProducers) {
      await consumeProducer(
        roomId,
        producer.producerId
      );
    }

    setStatus(
      "Connected to Pathwaay SFU. Waiting for participants..."
    );
  } catch (error) {
    console.error(error);

    setStatus(`ERROR: ${error.message}`);

    joinButton.disabled = false;
  }
}

// =========================================================
// NEW PRODUCER
// =========================================================

socket.on("newProducer", async (data) => {
  try {
    const roomId = roomIdInput.value.trim();

    setStatus(
      `New ${data.kind} producer detected...`
    );

    await consumeProducer(
      roomId,
      data.producerId
    );

    setStatus("Remote media connected.");
  } catch (error) {
    console.error(
      "newProducer error:",
      error
    );

    setStatus(
      `Consumer error: ${error.message}`
    );
  }
});

// =========================================================
// CONSUME PRODUCER
// =========================================================

async function consumeProducer(
  roomId,
  producerId
) {
  if (consumers.has(producerId)) {
    return;
  }

  if (!recvTransport) {
    throw new Error(
      "Receive transport is not ready"
    );
  }

  if (!device) {
    throw new Error(
      "mediasoup device is not ready"
    );
  }

  const response = await request("consume", {
    roomId,
    transportId: recvTransport.id,
    producerId,
    rtpCapabilities:
      device.recvRtpCapabilities,
  });

  const consumer = await recvTransport.consume({
    id: response.consumer.id,
    producerId: response.consumer.producerId,
    kind: response.consumer.kind,
    rtpParameters:
      response.consumer.rtpParameters,
  });

  consumers.set(producerId, consumer);

  const mediaStream = new MediaStream([
    consumer.track,
  ]);

  const video = document.createElement("video");

  video.autoplay = true;
  video.playsInline = true;
  video.controls = false;
  video.width = 400;
  video.dataset.producerId = producerId;

  video.srcObject = mediaStream;

  remoteVideos.appendChild(video);

  await request("resumeConsumer", {
    roomId,
    consumerId: consumer.id,
  });

  console.log(
    `Consumer ready: ${consumer.id}`
  );
}

// =========================================================
// CONSUMER CLOSED
// =========================================================

socket.on("consumerClosed", (data) => {
  const consumer = consumers.get(
    data.producerId
  );

  if (consumer) {
    consumer.close();
    consumers.delete(data.producerId);
  }

  const video =
    remoteVideos.querySelector(
      `[data-producer-id="${data.producerId}"]`
    );

  if (video) {
    video.remove();
  }
});

// =========================================================
// SOCKET CONNECTION
// =========================================================

socket.on("connect", () => {
  setStatus(
    "Connected to Pathwaay SFU server."
  );
});

socket.on("connect_error", (error) => {
  console.error(error);

  setStatus(
    "Could not connect to SFU server."
  );
});

// =========================================================
// JOIN BUTTON
// =========================================================

joinButton.addEventListener(
  "click",
  joinRoom
);