import { CFG } from "./config.js";
import { createApp } from "./app.js";

const { fetch } = createApp(CFG);

const server = Bun.serve({
  hostname: CFG.host,
  port: CFG.port,
  idleTimeout: 255,
  maxRequestBodySize: CFG.maxBodyBytes,
  fetch,
});

console.log(`rudder2api v${CFG.version} listening on http://${server.hostname}:${server.port}`);
console.log(`docs: http://${server.hostname}:${server.port}/ (Postman collection)`);
console.log(`api key: ${CFG.key.slice(0, 6)}… (set RUDDER2API_KEY or see data/api-key.txt)`);
