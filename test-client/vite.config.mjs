import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig, loadEnv } from "vite";

const clientDirectory = path.dirname(fileURLToPath(import.meta.url));
const certificateDirectory = path.resolve(clientDirectory, "..", "certs");

// Test-only room list so devices on the LAN find each other (Kaenyon uses
// Supabase presence for this). Entries expire 15 s after their last ping.
function lobby() {
  const rooms = new Map();
  return {
    name: "lobby",
    configureServer(server) {
      server.middlewares.use("/lobby", (req, res) => {
        const url = new URL(req.url, "http://x");
        const room = url.searchParams.get("room") || "";
        const members = rooms.get(room) || new Map();
        rooms.set(room, members);
        const sessionId = url.searchParams.get("sessionId");
        if (sessionId) members.set(sessionId, Date.now());
        for (const [id, at] of members) if (Date.now() - at > 15000) members.delete(id);
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify([...members.keys()]));
      });
    },
  };
}

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, clientDirectory, "");
  // The SFU's own .env, so the token is configured in one place.
  const sfuEnv = loadEnv(mode, path.resolve(clientDirectory, ".."), "");
  const useHttps = env.VITE_HTTPS === "true";
  const keyPath = path.join(certificateDirectory, "lan-key.pem");
  const certificatePath = path.join(certificateDirectory, "lan.pem");

  if (useHttps && (!fs.existsSync(keyPath) || !fs.existsSync(certificatePath))) {
    throw new Error("HTTPS certificates are missing. Create certs/lan-key.pem and certs/lan.pem; see README.md.");
  }

  return {
    plugins: [lobby()],
    server: {
      host: "0.0.0.0",
      port: 5173,
      strictPort: true,
      https: useHttps ? { key: fs.readFileSync(keyPath), cert: fs.readFileSync(certificatePath) } : undefined,
      // Plays the part of Kaenyon's server: adds the secret token, which never reaches the browser.
      proxy: {
        "/sfu": {
          target: `http://127.0.0.1:${sfuEnv.PORT || 3000}`,
          rewrite: (p) => p.replace(/^\/sfu/, `/v1/apps/${sfuEnv.APP_ID}`),
          headers: { Authorization: `Bearer ${sfuEnv.APP_TOKEN}` },
        },
      },
    },
  };
});
