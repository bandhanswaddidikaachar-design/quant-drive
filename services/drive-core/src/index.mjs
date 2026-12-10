/**
 * QuantDrive Core HTTP Entrypoint.
 */

import { createDriveServer } from "./server.mjs";

const port = Number(process.env.QUANT_DRIVE_PORT || 4210);
const host = process.env.QUANT_DRIVE_BIND || "127.0.0.1";

const app = createDriveServer();

app.server.listen(port, host, () => {
  console.log(
    JSON.stringify({
      service: "quant-drive/drive-core",
      listening: `http://${host}:${port}`,
      storage_driver: app.objectStore.driver,
    }),
  );
});

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, async () => {
    await app.close();
    process.exit(0);
  });
}
