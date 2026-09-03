import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig, loadEnv } from "vite";

const clientDirectory = path.dirname(fileURLToPath(import.meta.url));
const certificateDirectory = path.resolve(clientDirectory, "..", "certs");

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, clientDirectory, "");
  const useHttps = env.VITE_HTTPS === "true";
  const keyPath = path.join(certificateDirectory, "lan-key.pem");
  const certificatePath = path.join(certificateDirectory, "lan.pem");

  if (useHttps && (!fs.existsSync(keyPath) || !fs.existsSync(certificatePath))) {
    throw new Error("HTTPS certificates are missing. Create certs/lan-key.pem and certs/lan.pem; see README.md.");
  }

  return {
    server: {
      host: "0.0.0.0",
      port: 5173,
      strictPort: true,
      https: useHttps ? { key: fs.readFileSync(keyPath), cert: fs.readFileSync(certificatePath) } : undefined,
    },
  };
});
