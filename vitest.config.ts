import { cloudflareTest } from '@cloudflare/vitest-plugin';
import { config } from 'dotenv';
import { defineConfig } from 'vitest/config';

config({ path: '.dev.vars' });

export default defineConfig({
	test: {
		projects: [
			{
				plugins: [
					cloudflareTest({
						wrangler: {
							configPath: './wrangler.toml',
							environment: 'production',
						},
						miniflare: {
							bindings: {
								XBOX_APIKEY: process.env.XBOX_APIKEY || '',
								STEAM_APIKEY: process.env.STEAM_APIKEY || '',
							},
						},
					}),
				],
				test: {
					name: 'worker',
					include: ['test/**/*.test.ts'],
					testTimeout: 10000,
				},
			},
			{
				// the proxy server runs on Node inside the container, not in the Workers runtime
				test: {
					name: 'container',
					include: ['container/**/*.test.ts'],
				},
			},
		],
	},
});
