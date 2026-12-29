import { runInDurableObject } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import {
	describe,
	expect,
	it,
	vi,
} from 'vitest';

import { HytaleProxyContainer } from '../src/libs/hytale-proxy-container';

type FetchHandler = (request: Request) => Response | Promise<Response>;

// Follows the runtime contract: start() returns before the port listens and throws when already running.
class FakeContainer {
	private exitReason?: Error;

	running = false;
	failures: Error[] = [];
	refusedConnections = 0;

	readonly start = vi.fn((_options?: ContainerStartupOptions) => {
		if (this.running) {
			throw new Error('start() cannot be called on a container that is already running.');
		}
		this.running = true;
		this.exitReason = this.failures.shift();
	});

	readonly setInactivityTimeout = vi.fn(async (_durationMs: number | bigint) => {});

	readonly monitor = vi.fn(async () => {
		if (this.exitReason) {
			throw this.exitReason;
		}
	});

	constructor(private readonly handler: FetchHandler) {}

	getTcpPort(port: number) {
		return {
			fetch: async (input: RequestInfo, init?: RequestInit) => {
				if (this.exitReason) {
					this.running = false;
				}
				if (!this.running || port !== 8080) {
					throw new Error('The container is not running, consider calling start()');
				}
				if (this.refusedConnections > 0) {
					this.refusedConnections--;
					throw new Error('The container is not listening in the TCP address 10.0.0.1:8080');
				}
				return this.handler(new Request(input, init));
			},
		};
	}
}

// the real server only accepts POST, so readiness has to cope with a 405
const proxyServer: FetchHandler = (request) => {
	if (request.method !== 'POST') {
		return new Response('Method not allowed', { status: 405 });
	}
	return Response.json({ username: 'player' });
};

// The constructor only accepts a genuine DurableObjectState, so borrow one from a class that needs no container.
async function withProxy(container: FakeContainer, callback: (proxy: HytaleProxyContainer, state: DurableObjectState) => Promise<void> | void) {
	const stub = env.HYTALE_TOKEN_MANAGER.getByName(crypto.randomUUID());
	await runInDurableObject(stub, async (_instance, state) => {
		Object.defineProperty(state, 'container', { value: container });
		await callback(new HytaleProxyContainer(state, env), state);
	});
}

function proxyRequest() {
	return new Request('http://container/proxy', { method: 'POST', body: '{}' });
}

describe('hytale proxy container', () => {
	it('starts with internet access and waits for the port before proxying', async () => {
		const container = new FakeContainer(proxyServer);
		container.refusedConnections = 2;
		await withProxy(container, async (proxy) => {
			const response = await proxy.fetch(proxyRequest());

			expect(response.status).toBe(200);
			expect(await response.json()).toEqual({ username: 'player' });
			expect(container.start).toHaveBeenCalledExactlyOnceWith({ enableInternet: true });
			expect(container.setInactivityTimeout).toHaveBeenCalledWith(300000);
		});
	});

	it('shares one start between concurrent requests', async () => {
		const container = new FakeContainer(proxyServer);
		container.refusedConnections = 1;
		await withProxy(container, async (proxy) => {
			const responses = await Promise.all(Array.from({ length: 5 }, () => proxy.fetch(proxyRequest())));

			expect(responses.map(response => response.status)).toEqual([200, 200, 200, 200, 200]);
			expect(container.start).toHaveBeenCalledTimes(1);
		});
	});

	it('starts again after the container stops', async () => {
		const container = new FakeContainer(proxyServer);
		await withProxy(container, async (proxy) => {
			await proxy.fetch(proxyRequest());

			container.running = false;
			const response = await proxy.fetch(proxyRequest());

			expect(response.status).toBe(200);
			expect(container.start).toHaveBeenCalledTimes(2);
		});
	});

	it('restores the inactivity timeout when the durable object restarts around a running container', async () => {
		const container = new FakeContainer(proxyServer);
		container.running = true;

		await withProxy(container, () => {});

		expect(container.setInactivityTimeout).toHaveBeenCalledWith(300000);
		expect(container.start).not.toHaveBeenCalled();
	});

	it('never leaves a monitor pending on a running container', async () => {
		const container = new FakeContainer(proxyServer);
		await withProxy(container, async (proxy) => {
			await proxy.fetch(proxyRequest());

			expect(container.monitor).not.toHaveBeenCalled();
		});
	});

	it('retries while no container instance is available', async () => {
		const container = new FakeContainer(proxyServer);
		container.failures = [new Error('there is no container instance that can be provided to this durable object, try again later')];
		await withProxy(container, async (proxy) => {
			const response = await proxy.fetch(proxyRequest());

			expect(response.status).toBe(200);
			expect(container.start).toHaveBeenCalledTimes(2);
		});
	});

	it.each([
		['you are requesting too many containers per second', 429],
		['container exited with unexpected exit code: 1', 500],
	])('responds when startup fails with "%s"', async (message, status) => {
		const container = new FakeContainer(proxyServer);
		container.failures = [new Error(message)];
		await withProxy(container, async (proxy) => {
			const response = await proxy.fetch(proxyRequest());

			expect(response.status).toBe(status);
			expect(container.start).toHaveBeenCalledTimes(1);
		});
	});

	it('restarts the durable object when the container service connection is lost during startup', async () => {
		const container = new FakeContainer(proxyServer);
		container.failures = [new Error('Network connection lost.')];
		await withProxy(container, async (proxy, state) => {
			const abort = vi.spyOn(state, 'abort').mockImplementation(() => {});
			const response = await proxy.fetch(proxyRequest());

			expect(response.status).toBe(500);
			expect(abort).toHaveBeenCalledTimes(1);
		});
	});

	it('responds with a 500 when the container drops the connection', async () => {
		const container = new FakeContainer((request) => {
			if (request.method === 'POST') {
				throw new Error('Network connection lost.');
			}
			return new Response(null, { status: 405 });
		});

		await withProxy(container, async (proxy) => {
			const response = await proxy.fetch(proxyRequest());

			expect(response.status).toBe(500);
		});
	});

	it('handles alarms left behind by the previous Container class', async () => {
		await withProxy(new FakeContainer(proxyServer), async (proxy) => {
			await expect(proxy.alarm()).resolves.toBeUndefined();
		});
	});
});
