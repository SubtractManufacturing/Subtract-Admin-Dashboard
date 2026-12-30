import net from "node:net";
import { describe, expect, it } from "vitest";

describe("test network guard", () => {
  it("refuses a socket to another machine, however it is opened", async () => {
    expect(() => net.connect(443, "api.stripe.com")).toThrow(/blocked a connection/);
    expect(() => net.connect({ host: "db.example.com", port: 5432 })).toThrow(/db\.example\.com/);
    await expect(fetch("https://api.postmarkapp.com/email")).rejects.toThrow();
  });

  it("lets local services through", async () => {
    const server = net.createServer((socket) => socket.end()).listen(0, "127.0.0.1");
    await new Promise((resolve) => server.once("listening", resolve));
    const { port } = server.address() as net.AddressInfo;
    await new Promise<void>((resolve, reject) => {
      net.connect(port, "127.0.0.1").once("connect", resolve).once("error", reject);
    });
    server.close();
  });
});
