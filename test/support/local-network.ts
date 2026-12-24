/**
 * Local network pieces for outbound-HTTP tests (P3-05): an HTTP forward proxy that records what it
 * is asked to do, and a TLS front that serves a locally signed certificate in front of a plain
 * TCP target (for example the fake model server). Test infrastructure only.
 */
import { createServer, request as httpRequest } from 'node:http';
import type { IncomingHttpHeaders, Server } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import type { Server as HttpsServer } from 'node:https';
import { connect } from 'node:net';
import type { AddressInfo, Socket } from 'node:net';
import { createServer as createTlsServer } from 'node:tls';
import type { Server as TlsServer } from 'node:tls';
import type { TestPki } from './test-pki.js';

export interface ProxySeen {
  /** `CONNECT` for a tunnel, otherwise the method of a forwarded plain-HTTP request. */
  method: string;
  /** `host:port` of a CONNECT, or the absolute URL of a forwarded request. */
  target: string;
  headers: IncomingHttpHeaders;
}

export interface LocalProxy {
  /** `http://127.0.0.1:PORT` (`https://` when started with a PKI) */
  url: string;
  port: number;
  /** Everything the proxy was asked to do, in order. */
  readonly seen: ProxySeen[];
  /** Refuse CONNECT with this status instead of tunnelling (0 = tunnel). */
  refuseWith: number;
  stop(): Promise<void>;
}

function listen(server: Server | HttpsServer | TlsServer): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port));
  });
}

function closeAll(server: Server | HttpsServer | TlsServer, sockets: Set<Socket>): Promise<void> {
  return new Promise((resolve) => {
    for (const socket of sockets) socket.destroy();
    server.close(() => resolve());
  });
}

/**
 * Tunnels `CONNECT host:port` to the real target and forwards plain absolute-URI requests. With
 * `pki` the proxy itself speaks TLS (an `https://` proxy URL) with that PKI's leaf certificate.
 */
export async function startLocalProxy(pki?: TestPki): Promise<LocalProxy> {
  const seen: ProxySeen[] = [];
  const sockets = new Set<Socket>();
  const proxy: LocalProxy = {
    url: '',
    port: 0,
    seen,
    refuseWith: 0,
    stop: () => closeAll(server, sockets),
  };
  const onRequest: Parameters<typeof createServer>[1] = (req, res) => {
    const target = req.url ?? '';
    seen.push({ method: req.method ?? 'GET', target, headers: req.headers });
    let url: URL;
    try {
      url = new URL(target);
    } catch {
      res.writeHead(400).end();
      return;
    }
    const upstream = httpRequest(
      {
        host: url.hostname,
        port: url.port,
        path: url.pathname + url.search,
        method: req.method,
        headers: req.headers,
      },
      (upstreamRes) => {
        res.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.headers);
        upstreamRes.pipe(res);
      },
    );
    upstream.on('error', () => res.writeHead(502).end());
    req.pipe(upstream);
  };
  const server: Server | HttpsServer =
    pki === undefined
      ? createServer(onRequest)
      : createHttpsServer({ key: pki.serverKeyPem, cert: pki.serverCertPem }, onRequest);
  // `connection` for a plain server, `secureConnection` for TLS (tracks the sockets to destroy).
  server.on(pki === undefined ? 'connection' : 'secureConnection', (socket: Socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  server.on('connect', (req, clientSocket, head) => {
    const target = req.url ?? '';
    seen.push({ method: 'CONNECT', target, headers: req.headers });
    if (proxy.refuseWith !== 0) {
      clientSocket.end(`HTTP/1.1 ${proxy.refuseWith} Refused\r\nContent-Length: 0\r\n\r\n`);
      return;
    }
    const separator = target.lastIndexOf(':');
    const host = target.slice(0, separator);
    const port = Number(target.slice(separator + 1));
    const upstream = connect(port, host, () => {
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head.length > 0) upstream.write(head);
      upstream.pipe(clientSocket);
      clientSocket.pipe(upstream);
    });
    sockets.add(upstream);
    upstream.on('close', () => sockets.delete(upstream));
    upstream.on('error', () => clientSocket.destroy());
    clientSocket.on('error', () => upstream.destroy());
  });
  proxy.port = await listen(server);
  proxy.url = `${pki === undefined ? 'http' : 'https'}://127.0.0.1:${proxy.port}`;
  server.on('tlsClientError', () => undefined);
  return proxy;
}

export interface TlsFront {
  /** `https://127.0.0.1:PORT` */
  url: string;
  port: number;
  /** TLS handshakes that completed. */
  readonly handshakes: { count: number };
  stop(): Promise<void>;
}

/** Terminates TLS with the PKI's leaf certificate and relays the plain bytes to `targetPort` on loopback. */
export async function startTlsFront(pki: TestPki, targetPort: number): Promise<TlsFront> {
  const sockets = new Set<Socket>();
  const handshakes = { count: 0 };
  const server = createTlsServer({ key: pki.serverKeyPem, cert: pki.serverCertPem }, (tls) => {
    handshakes.count += 1;
    sockets.add(tls);
    const upstream = connect(targetPort, '127.0.0.1');
    sockets.add(upstream);
    tls.pipe(upstream);
    upstream.pipe(tls);
    const drop = (): void => {
      tls.destroy();
      upstream.destroy();
      sockets.delete(tls);
      sockets.delete(upstream);
    };
    tls.on('error', drop);
    upstream.on('error', drop);
    tls.on('close', drop);
    upstream.on('close', drop);
  });
  // A client that rejects the certificate aborts the handshake: not a test failure.
  server.on('tlsClientError', () => undefined);
  const port = await listen(server);
  return {
    url: `https://127.0.0.1:${port}`,
    port,
    handshakes,
    stop: () => closeAll(server, sockets),
  };
}
