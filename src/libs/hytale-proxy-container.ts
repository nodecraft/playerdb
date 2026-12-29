import { DurableObject } from 'cloudflare:workers';

import type { Environment } from '../types';

const PORT = 8080;
const INACTIVITY_TIMEOUT_MS = 5 * 60 * 1000;
const PROBE_TIMEOUT_MS = 5000;
const POLL_INTERVAL_MS = 300;
// callers give up after 10 seconds, and the container keeps booting for the next request regardless
const READY_TIMEOUT_MS = 10000;

const NO_INSTANCE_ERROR = 'there is no container instance that can be provided to this durable object';
const START_RATE_LIMITED_ERROR = 'you are requesting too many containers per second';
const CONNECTION_LOST_ERROR = 'network connection lost';

function hasMessage(err: unknown, message: string): boolean {
	return String(err).toLowerCase().includes(message);
}

export class HytaleProxyContainer extends DurableObject<Environment> {
	private readonly container: Container;
	private ready = false;
	private starting?: Promise<void>;

	constructor(ctx: DurableObjectState, env: Environment) {
		super(ctx, env);
		if (!ctx.container) {
			throw new Error('HytaleProxyContainer has no container configured');
		}
		this.container = ctx.container;

		// the timeout doesn't survive a durable object restart, but the container can
		if (this.container.running) {
			ctx.waitUntil(ctx.blockConcurrencyWhile(() => this.container.setInactivityTimeout(INACTIVITY_TIMEOUT_MS)));
		}
	}

	private async ensureReady(): Promise<void> {
		if (this.container.running && this.ready) {
			return;
		}
		// shared because start() throws if a concurrent request already started the container
		this.starting ??= this.startAndWaitForPort().finally(() => {
			this.starting = undefined;
		});
		await this.starting;
	}

	private async startAndWaitForPort(): Promise<void> {
		this.ready = false;
		const deadline = Date.now() + READY_TIMEOUT_MS;
		let startAttempted = false;
		let lastError: unknown;

		while (Date.now() < deadline) {
			if (!this.container.running) {
				if (startAttempted) {
					lastError = await this.getExitReason();
					if (!hasMessage(lastError, NO_INSTANCE_ERROR)) {
						throw lastError;
					}
				}
				this.container.start({ enableInternet: true });
				startAttempted = true;
			}

			try {
				await this.container.setInactivityTimeout(INACTIVITY_TIMEOUT_MS);
				// any response means the server is listening, it answers this GET with a 405
				const response = await this.container.getTcpPort(PORT).fetch('http://container/', {
					signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
				});
				await response.body?.cancel();
				this.ready = true;
				return;
			} catch (err) {
				lastError = err;
			}
			await scheduler.wait(POLL_INTERVAL_MS);
		}

		if (hasMessage(lastError, CONNECTION_LOST_ERROR)) {
			// a durable object can get stuck on a dead connection to the container service, only a restart reconnects it
			this.ctx.abort('Lost connection to the container service');
		}
		throw lastError;
	}

	// only call once stopped: a pending monitor() blocks eviction for up to 15 minutes, delaying the inactivity timeout
	private async getExitReason(): Promise<unknown> {
		try {
			await this.container.monitor();
			return new Error('Container exited before it was ready');
		} catch (err) {
			return err;
		}
	}

	async fetch(request: Request): Promise<Response> {
		try {
			await this.ensureReady();
			return await this.container.getTcpPort(PORT).fetch(request);
		} catch (err) {
			console.error('[Hytale] Container proxy error:', err);
			// callers treat a 429 as rate limiting, which moves them on to the next fallback
			const status = hasMessage(err, START_RATE_LIMITED_ERROR) ? 429 : 500;
			return new Response(`Container proxy error: ${String(err)}`, { status });
		}
	}

	// the previous Container base class left an alarm pending on every instance, which would error without a handler
	async alarm(): Promise<void> {}
}
