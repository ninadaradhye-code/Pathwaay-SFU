// LAN test page: the same calls Kaenyon makes to Cloudflare Realtime, against
// this SFU. Join the same room on a PC and a phone to see each other.
const roomIdInput = document.getElementById("roomId");
const joinButton = document.getElementById("joinButton");
const localVideo = document.getElementById("localVideo");
const remoteVideos = document.getElementById("remoteVideos");
const statusElement = document.getElementById("status");

function setStatus(message) {
  console.log(message);
  statusElement.textContent = message;
}

async function sfu(method, path, body) {
  const res = await fetch(`/sfu${path}`, {
    method,
    headers: { "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });
  const json = await res.json();
  if (!res.ok || json.errorCode) throw new Error(json.errorDescription || `HTTP ${res.status}`);
  return json;
}

async function join() {
  joinButton.disabled = true;
  const room = roomIdInput.value.trim();
  const stream = await navigator.mediaDevices.getUserMedia({ video: { width: { ideal: 640 }, height: { ideal: 360 } }, audio: true });
  localVideo.srcObject = stream;

  const { sessionId } = await sfu("POST", "/sessions/new");
  const pc = new RTCPeerConnection({ bundlePolicy: "max-bundle" });
  const owners = new Map(); // mid -> remote sessionId
  pc.ontrack = (e) => {
    const owner = owners.get(e.transceiver.mid);
    if (!owner) return;
    let video = document.getElementById(`v-${owner}`);
    if (!video) {
      video = Object.assign(document.createElement("video"), { id: `v-${owner}`, autoplay: true, playsInline: true, width: 320 });
      remoteVideos.append(video);
    }
    // A fresh stream each time, so the element starts playing the new track.
    video.srcObject = new MediaStream([...(video.srcObject?.getTracks() || []), e.track]);
  };
  pc.oniceconnectionstatechange = () => setStatus(`Room ${room} · connection ${pc.iceConnectionState}`);

  // Publish: camera with the same three simulcast layers Kaenyon uses, plus the mic.
  const cam = pc.addTransceiver(stream.getVideoTracks()[0], {
    direction: "sendonly",
    sendEncodings: [
      { rid: "f", scaleResolutionDownBy: 1, maxBitrate: 900_000 },
      { rid: "h", scaleResolutionDownBy: 2, maxBitrate: 350_000 },
      { rid: "q", scaleResolutionDownBy: 4, maxBitrate: 120_000 },
    ],
  });
  const mic = pc.addTransceiver(stream.getAudioTracks()[0], { direction: "sendonly" });
  const offer = await pc.createOffer();
  await pc.setLocalDescription(offer);
  const pushed = await sfu("POST", `/sessions/${sessionId}/tracks/new`, {
    sessionDescription: { type: "offer", sdp: offer.sdp },
    tracks: [
      { location: "local", mid: cam.mid, trackName: "cam" },
      { location: "local", mid: mic.mid, trackName: "mic" },
    ],
  });
  await pc.setRemoteDescription(pushed.sessionDescription);

  // Every 2 s: announce ourselves and pull anyone new (one at a time).
  const pulled = new Set();
  const tick = async () => {
    const members = await (await fetch(`/lobby?room=${encodeURIComponent(room)}&sessionId=${sessionId}`)).json();
    for (const other of members.filter((id) => id !== sessionId && !pulled.has(id))) {
      pulled.add(other);
      const r = await sfu("POST", `/sessions/${sessionId}/tracks/new`, {
        tracks: [
          { location: "remote", sessionId: other, trackName: "cam", simulcast: { preferredRid: "h" } },
          { location: "remote", sessionId: other, trackName: "mic" },
        ],
      });
      r.tracks.forEach((t) => t.mid && owners.set(t.mid, other));
      if (r.requiresImmediateRenegotiation) {
        await pc.setRemoteDescription(r.sessionDescription);
        const answer = await pc.createAnswer();
        await pc.setLocalDescription(answer);
        await sfu("PUT", `/sessions/${sessionId}/renegotiate`, { sessionDescription: { type: "answer", sdp: answer.sdp } });
      }
    }
  };
  const loop = () => tick().catch((e) => setStatus(`Error: ${e.message}`)).finally(() => setTimeout(loop, 2000));
  loop();
}

joinButton.addEventListener("click", () => {
  join().catch((e) => {
    setStatus(`Error: ${e.message}`);
    joinButton.disabled = false;
  });
});
