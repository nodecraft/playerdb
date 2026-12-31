import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from 'vitest';

import { errorCode } from '../src/libs/helpers';
import { helpers as minecraftHelpers } from '../src/libs/minecraft';
import worker from '../src/worker';

const IncomingRequest = Request<unknown, IncomingRequestCfProperties>;

let nodecraftReply: () => Response;

async function lookup(query: string) {
	const ctx = createExecutionContext();
	const response = await worker.fetch(new IncomingRequest(`http://localhost/api/player/minecraft/${query}`), env, ctx);
	await waitOnExecutionContext(ctx);
	return { status: response.status, json: await response.json<any>() };
}

describe('minecraft lookups when Mojang throttles every earlier hop', () => {
	beforeEach(() => {
		vi.spyOn(minecraftHelpers, 'tcpRequest').mockRejectedValue(new errorCode('minecraft.rate_limited', { statusCode: 429 }));
		vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
			const url = input instanceof Request ? input.url : String(input);
			if (url.startsWith('https://api.nodecraft.com/')) {
				return nodecraftReply();
			}
			return new Response(null, { status: 429 });
		});
	});

	afterEach(() => {
		vi.restoreAllMocks();
	});

	it('reports and negatively caches a player the nodecraft API cannot find', async () => {
		nodecraftReply = () => Response.json({ error: 'Player not found' }, { status: 404 });
		const name = `nope_${crypto.randomUUID().slice(0, 8)}`;

		const { status, json } = await lookup(name);

		expect(status).toBe(400);
		expect(json.code).toBe('minecraft.invalid_username');
		expect(await env.PLAYERDB_CACHE.get(`minecraft-username-${name}`, 'json')).toEqual({ __invalid: true });
	});

	it('does not treat an unrelated nodecraft API 404 as a missing player', async () => {
		nodecraftReply = () => new Response(null, { status: 404 });
		const name = `nope_${crypto.randomUUID().slice(0, 8)}`;

		const { status, json } = await lookup(name);

		expect(status).toBe(500);
		expect(json.code).toBe('minecraft.api_failure');
		expect(await env.PLAYERDB_CACHE.get(`minecraft-username-${name}`)).toBeNull();
	});

	it.each([
		['offline-mode v3', 'bc11dd8e-6a61-3901-97e7-ca0e576df566'],
		['Floodgate', '00000000-0000-0000-0009-01f9af5c4b00'],
		['undashed v3', 'bc11dd8e6a61390197e7ca0e576df566'],
		['non-hex', 'iloveshelovemeiknowthatimnothing'],
	])('rejects a %s UUID without calling upstream', async (_kind, uuid) => {
		const { status, json } = await lookup(uuid);

		expect(status).toBe(400);
		expect(json.code).toBe('minecraft.invalid_username');
		expect(minecraftHelpers.tcpRequest).not.toHaveBeenCalled();
		expect(globalThis.fetch).not.toHaveBeenCalled();
	});
});
