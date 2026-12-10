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

const announcedIp = process.env.ANNOUNCED_IP || detectLanIp();

if (!process.env.ANNOUNCED_IP && announcedIp) {
  console.warn(`ANNOUNCED_IP is not set; using detected address ${announcedIp}. On a cloud server set it to the public IP.`);
}

if (!process.env.APP_ID || !process.env.APP_TOKEN || process.env.APP_TOKEN.length < 32) {
  console.error("Set APP_ID and APP_TOKEN (at least 32 characters) in .env. Kaenyon uses them as CF_REALTIME_APP_ID / CF_REALTIME_APP_TOKEN.");
  process.exit(1);
}

module.exports = {
  announcedIp,
  appId: process.env.APP_ID,
  appToken: process.env.APP_TOKEN,
  // The HTTP API listens on localhost only; Caddy (or another HTTPS proxy) sits in front of it.
  port: Number(process.env.PORT || 3000),
  // Worker i receives media on UDP and TCP port rtcPort + i.
  rtcPort: Number(process.env.RTC_PORT || 40000),
  workers: Number(process.env.WORKERS || os.cpus().length),
};
