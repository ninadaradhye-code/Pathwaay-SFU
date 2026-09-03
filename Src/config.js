const fs = require("fs");
const os = require("os");
const path = require("path");

function loadDotEnv() {
  const envPath = path.resolve(__dirname, "..", ".env");

  if (!fs.existsSync(envPath)) return;

  for (const line of fs.readFileSync(envPath, "utf8").split(/\r?\n/)) {
    const match = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (!match || line.trim().startsWith("#") || process.env[match[1]]) continue;

    process.env[match[1]] = match[2].replace(/^['"]|['"]$/g, "");
  }
}

function detectLanIp() {
  for (const addresses of Object.values(os.networkInterfaces())) {
    for (const address of addresses || []) {
      if (address.family === "IPv4" && !address.internal) return address.address;
    }
  }
  return undefined;
}

loadDotEnv();

const lanIp = process.env.LAN_IP || detectLanIp();

if (!process.env.LAN_IP && lanIp) {
  console.warn(`LAN_IP is not set; using detected address ${lanIp}. Set LAN_IP in .env to make this repeatable.`);
}

module.exports = {
  lanIp,
  port: Number(process.env.PORT || 3000),
  clientPort: Number(process.env.CLIENT_PORT || 5173),
  httpsEnabled: process.env.HTTPS === "true",
  certificateDirectory: path.resolve(__dirname, "..", "certs"),
};
