const http = require('http');
const supertest = require('supertest');

/**
 * KMH: serve a test app on 127.0.0.1 instead of letting supertest do it.
 *
 * supertest's request(app) calls app.listen(0), which binds the dual-stack
 * wildcard ('::'), then connects to 127.0.0.1. On macOS a '::' listener can
 * share its port with another process's 127.0.0.1 listener, and the kernel
 * hands a 127.0.0.1 connection to the more specific socket: the test then
 * talks to that process (a stray 404 'not found', or "Parse Error: Expected
 * HTTP/" when it is not an HTTP server). A server bound to 127.0.0.1 itself
 * cannot share its port with another 127.0.0.1 listener, and it wins over any
 * '::' one, so the request always reaches the app under test.
 *
 * Servers stay open until closeLoopbackServers(): call it in afterEach.
 */

const servers = new Set();

/** @returns {Promise<import('http').Server>} listening on 127.0.0.1, random port */
async function listenOnLoopback(app) {
  const server = http.createServer(app);
  servers.add(server);
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });
  return server;
}

/** supertest bound to `app` served on 127.0.0.1. */
async function loopbackRequest(app) {
  return supertest(await listenOnLoopback(app));
}

/** Closes every server listenOnLoopback opened, with its open connections. */
async function closeLoopbackServers() {
  const open = [...servers];
  servers.clear();
  await Promise.all(
    open.map(
      (server) =>
        new Promise((resolve) => {
          if (!server.listening) {
            return resolve();
          }
          server.close(() => resolve());
          server.closeAllConnections();
        }),
    ),
  );
}

module.exports = { listenOnLoopback, loopbackRequest, closeLoopbackServers };
