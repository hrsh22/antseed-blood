import assert from 'node:assert/strict';
import net from 'node:net';
import test from 'node:test';
import { portPairs } from './ports.mjs';

test('a released gateway port cannot become another fixture’s buyer', async t => {
  // Simulate an OS that immediately reissues the first released port.
  const listen = net.Server.prototype.listen;
  let first, number;
  t.mock.method(net.Server.prototype, 'listen', function (port, ...args) {
    if (port === 0 && !first) {
      first = this;
      this.prependOnceListener('listening', () => { number = this.address().port; });
    } else if (port === 0 && number && !first.listening) {
      port = number;
      number = undefined;
    }
    return listen.call(this, port, ...args);
  });
  const pairs = await portPairs(4);
  const ports = pairs.flatMap(({ port, buyer }) => [port, buyer]);
  assert.equal(new Set(ports).size, 8);
});
