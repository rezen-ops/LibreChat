const net = require('net');
const supertest = require('supertest');
const express = require('express');
const { listenOnLoopback, loopbackRequest, closeLoopbackServers } = require('~/test/loopback');

/**
 * KMH: the KMH route tests reach their app through ~/test/loopback, not
 * supertest's request(app): its '::' listener could share a port with
 * another process's 127.0.0.1 listener on macOS, and the request then went
 * to that process (flaky 404 'not found' / "Parse Error: Expected HTTP/").
 */

const sockets = [];
afterEach(async () => {
  sockets.splice(0).forEach((s) => s.destroy());
  await closeLoopbackServers();
});

function whoAmI() {
  const app = express();
  app.use((req, res) => res.json({ me: 'app', local: req.socket.localAddress }));
  return app;
}

/** Listens on '::' (app.listen's default host) at `port`; null where the OS refuses the share. */
function wildcardDecoy(port) {
  return new Promise((resolve, reject) => {
    const decoy = net.createServer((socket) => {
      sockets.push(socket);
      socket.end(
        'HTTP/1.1 404 Not Found\r\nContent-Length: 9\r\nConnection: close\r\n\r\nnot found',
      );
    });
    decoy.once('error', (err) => (err.code === 'EADDRINUSE' ? resolve(null) : reject(err)));
    decoy.listen(port, () => resolve(decoy));
  });
}

describe('loopback test server', () => {
  it('serves on 127.0.0.1, not the dual-stack wildcard supertest uses', async () => {
    const res = await (await loopbackRequest(whoAmI())).get('/');
    expect(res.body).toEqual({ me: 'app', local: '127.0.0.1' });
  });

  it('keeps 127.0.0.1 connections when another socket listens on [::] at its port', async () => {
    const server = await listenOnLoopback(whoAmI());
    const decoy = await wildcardDecoy(server.address().port);
    try {
      const res = await supertest(server).get('/');
      expect(res.status).toBe(200);
      expect(res.body.me).toBe('app');
    } finally {
      decoy?.close();
    }
  });

  it('closes its servers and their open connections', async () => {
    const server = await listenOnLoopback(whoAmI());
    const socket = net.connect(server.address().port, '127.0.0.1');
    sockets.push(socket);
    socket.on('error', () => {}); // the forced close resets it
    await new Promise((resolve) => socket.once('connect', resolve));
    const closed = new Promise((resolve) => socket.once('close', resolve));
    await closeLoopbackServers();
    expect(server.listening).toBe(false);
    await closed;
  });
});
