// A free local port that fetch() will use. Windows may hand out any port above 1024, and fetch()
// refuses some of those as "bad port" (Fetch: port blocking), which failed a test now and then.
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";

const REFUSED_BY_FETCH = new Set([
  1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061, 6000, 6566, 6665, 6666, 6667, 6668, 6669, 6679, 6697, 10080,
]);

/** Starts the server on a free port of this machine that fetch() will use, and gives the port. */
export async function listenOnFreePort(server: Server): Promise<number> {
  for (;;) {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        server.off("error", reject);
        resolve();
      });
    });
    const { port } = server.address() as AddressInfo;
    if (!REFUSED_BY_FETCH.has(port)) return port;
    await new Promise((resolve) => server.close(resolve));
  }
}
