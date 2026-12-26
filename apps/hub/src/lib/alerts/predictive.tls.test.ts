import net from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { certExpiryDaysDefault } from "./predictive";

let connections = 0;
const server = net.createServer((s) => {
  connections++;
  s.destroy();
});
let port = 0;

beforeAll(async () => {
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  port = (server.address() as net.AddressInfo).port;
});
afterAll(() => {
  delete process.env.HEIMDALL_ALLOW_PRIVATE_HOSTS;
  server.close();
});

describe("certificate expiry probe", () => {
  it("does not connect to a private address unless it is allowed", async () => {
    delete process.env.HEIMDALL_ALLOW_PRIVATE_HOSTS;
    await expect(certExpiryDaysDefault("127.0.0.1", port, 1000)).rejects.toThrow(/blocked_host/);
    await expect(certExpiryDaysDefault("localhost", port, 1000)).rejects.toThrow(/blocked_host/);
    expect(connections).toBe(0);

    process.env.HEIMDALL_ALLOW_PRIVATE_HOSTS = "127.0.0.1";
    await expect(certExpiryDaysDefault("127.0.0.1", port, 1000)).rejects.not.toThrow(/blocked_host/);
    expect(connections).toBe(1);
  });
});
