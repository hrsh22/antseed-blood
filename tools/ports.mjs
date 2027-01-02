import { once } from 'node:events';
import net from 'node:net';

// The CLIs take port numbers, not open sockets. Keep every port bound until
// the whole parallel test batch has its assignments. Otherwise the OS can
// hand a gateway's port to another fixture's buyer before the gateway binds.
export async function portPairs(count) {
  const listeners = [];
  async function reserve() {
    const server = net.createServer();
    listeners.push(server);
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    return server.address().port;
  }
  try {
    const pairs = [];
    for (let i = 0; i < count; i++) pairs.push({ port: await reserve(), buyer: await reserve() });
    return pairs;
  } finally {
    for (const server of listeners) server.close();
  }
}
