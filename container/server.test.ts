import { once } from 'node:events';
import http from 'node:http';
import https from 'node:https';

import {
	afterAll,
	beforeAll,
	expect,
	it,
	vi,
} from 'vitest';

import type { AddressInfo } from 'node:net';

const upstream = http.createServer();
let proxy: http.Server;

function urlOf(server: http.Server) {
	return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

function lookup(signal?: AbortSignal) {
	return fetch(urlOf(proxy), {
		method: 'POST',
		body: JSON.stringify({ url: 'https://upstream.test/profile' }),
		signal,
	});
}

beforeAll(async () => {
	upstream.listen(0, '127.0.0.1');
	await once(upstream, 'listening');

	// the proxy only talks to port 443 over TLS, so point it at the local upstream instead
	vi.spyOn(https, 'request').mockImplementation(((_options: https.RequestOptions, callback: (res: http.IncomingMessage) => void) => http.request(urlOf(upstream), callback)) as typeof https.request);

	// the proxy listens on a fixed port as soon as it's imported, which could already be in use
	const createServer = vi.spyOn(http, 'createServer');
	const listen = http.Server.prototype.listen;
	vi.spyOn(http.Server.prototype, 'listen').mockImplementationOnce(function(this: http.Server) {
		return listen.call(this, 0, '127.0.0.1');
	});
	await import('./server');
	proxy = createServer.mock.results[0].value;
	await once(proxy, 'listening');
});

afterAll(() => {
	vi.restoreAllMocks();
	for (const server of [proxy, upstream]) {
		server.closeAllConnections();
		server.close();
	}
});

it('cancels the upstream request when the caller leaves early, and keeps serving', async () => {
	const caller = new AbortController();
	const abandoned = lookup(caller.signal);
	const [, upstreamResponse] = await once(upstream, 'request') as [http.IncomingMessage, http.ServerResponse];

	const upstreamClosed = once(upstreamResponse, 'close');
	caller.abort();
	await expect(abandoned).rejects.toThrow('aborted');
	await upstreamClosed;

	upstream.once('request', (_req, res) => res.end('{"username":"player"}'));
	const response = await lookup();

	expect(response.status).toBe(200);
	expect(await response.json()).toEqual({ username: 'player' });
});
