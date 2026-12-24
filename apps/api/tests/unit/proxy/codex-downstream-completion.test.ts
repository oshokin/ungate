import Fastify from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('src/auth/openai/openai-oauth-service', () => ({
	OpenAIOAuthService: { getValidToken: () => Promise.resolve({ accessToken: 'test', accountId: 'account' }) }
}));
vi.mock('src/database/app-settings', () => ({ Settings: { get: () => ({}) } }));
vi.mock('src/security/outbound-request', () => ({ fetchWithHeaderTimeout: vi.fn() }));

import { CompletionStreamingGateway } from 'src/orchestration/openai/streaming-gateway';
import { OpenAiClient } from 'src/proxy/openai-client';
import { fetchWithHeaderTimeout } from 'src/security/outbound-request';
import { reliableOpenAiStream } from 'src/streaming/stream-reliability';

const encoder = new TextEncoder();
const event = (value: unknown) => `data: ${JSON.stringify(value)}\n\n`;

function source(id: string, complete: boolean, coalesced = false) {
	const cancel = vi.fn();
	let controller!: ReadableStreamDefaultController<Uint8Array>;
	const body = new ReadableStream<Uint8Array>({
		start(c) {
			controller = c;
			const prefix =
				event({ type: 'response.created', response: { id: `resp_${id}` } }) +
				event({ type: 'response.output_text.delta', delta: `answer-${id}` });
			const terminal = event({ type: 'response.completed', response: {} });
			c.enqueue(encoder.encode(prefix + (complete && coalesced ? terminal : '')));
			if (complete && !coalesced) c.enqueue(encoder.encode(terminal));
			// Deliberately never close: terminal SSE, not provider EOF, must finish HTTP.
		},
		cancel
	});

	return { body, cancel, controller, response: new Response(body) };
}

async function proxy(upstream: ReturnType<typeof source>) {
	vi.mocked(fetchWithHeaderTimeout).mockResolvedValueOnce(upstream.response);

	return OpenAiClient.proxy({ model: 'gpt-5.4', stream: true, messages: [{ role: 'user', content: 'continue' }] });
}

describe('Codex downstream completion without tools', () => {
	afterEach(() => {
		vi.useRealTimers();
		vi.clearAllMocks();
	});

	it.each([false, true])('ends actual gateway HTTP with upstream still open (coalesced=%s)', async (coalesced) => {
		const upstreams: ReturnType<typeof source>[] = [];
		const app = Fastify();
		app.post('/v1/chat/completions', async (_request, reply) => {
			const upstream = source(String(upstreams.length), true, coalesced);
			upstreams.push(upstream);
			const result = await proxy(upstream);

			return CompletionStreamingGateway.sendOpenAiPassthroughStream(reply, result.response);
		});
		try {
			for (let index = 0; index < 3; index++) {
				const result = await app.inject({ method: 'POST', url: '/v1/chat/completions' });
				expect(result.statusCode).toBe(200);
				expect(result.headers['content-type']).toContain('text/event-stream');
				const frames = result.body.split('\n\n').filter(Boolean);
				expect(frames.at(-1)).toBe('data: [DONE]');
				expect(frames.filter((frame) => frame === 'data: [DONE]')).toHaveLength(1);
				const chunks = frames.slice(0, -1).map(
					(frame) =>
						JSON.parse(frame.slice(6)) as {
							id: string;
							choices: { delta: { content?: string }; finish_reason: string | null }[];
						}
				);
				expect(chunks.filter((chunk) => chunk.choices[0].finish_reason === 'stop')).toHaveLength(1);
				expect(chunks.at(-1)?.choices[0]).toMatchObject({ delta: {}, finish_reason: 'stop' });
				expect(chunks.map((chunk) => chunk.choices[0].delta.content ?? '').join('')).toBe(`answer-${index}`);
				expect(new Set(chunks.map((chunk) => chunk.id))).toEqual(new Set([`chatcmpl-${index}`]));
				expect(result.body).not.toContain('tool_calls');
				expect(upstreams[index].cancel).toHaveBeenCalledOnce();
				expect(upstreams[index].body.locked).toBe(false);
			}
		} finally {
			await app.close();
		}
	});

	it.each([false, true])('releases all stream timers across separate completed requests (coalesced=%s)', async (coalesced) => {
		vi.useFakeTimers();
		for (let index = 0; index < 3; index++) {
			const upstream = source(String(index), true, coalesced);
			const { response } = await proxy(upstream);
			const output = await new Response(reliableOpenAiStream(response.body!)).text();
			expect(output).toContain(`answer-${index}`);
			expect(output.match(/"finish_reason":"stop"/g)).toHaveLength(1);
			expect(output.match(/data: \[DONE\]/g)).toHaveLength(1);
			expect(upstream.cancel).toHaveBeenCalledOnce();
			expect(upstream.body.locked).toBe(false);
			expect(response.body!.locked).toBe(false);
			expect(vi.getTimerCount()).toBe(0);
			await vi.advanceTimersByTimeAsync(300_000);
			expect(vi.getTimerCount()).toBe(0);
		}
	});

	it('cancels the full downstream chain during an outstanding provider read', async () => {
		vi.useFakeTimers();
		const upstream = source('cancel', false);
		const { response } = await proxy(upstream);
		const reader = reliableOpenAiStream(response.body!).getReader();
		const first = await reader.read();
		expect(new TextDecoder().decode(first.value)).toContain('answer-cancel');
		const pending = reader.read();
		await vi.advanceTimersByTimeAsync(0);
		await reader.cancel('client disconnected');
		const cancelledRead = await pending;
		expect(cancelledRead).toEqual({ value: undefined, done: true });
		await vi.advanceTimersByTimeAsync(0);
		expect(upstream.cancel).toHaveBeenCalledExactlyOnceWith('client disconnected');
		expect(upstream.body.locked).toBe(false);
		expect(response.body!.locked).toBe(false);
		expect(vi.getTimerCount()).toBe(0);
	});

	it('bounds backpressured heartbeat output and drains terminal frames once', async () => {
		vi.useFakeTimers();
		const upstream = source('pressure', false);
		const { response } = await proxy(upstream);
		const stream = reliableOpenAiStream(response.body!);
		await vi.advanceTimersByTimeAsync(150_000);
		upstream.controller.enqueue(encoder.encode(event({ type: 'response.completed', response: {} })));
		const output = await new Response(stream).text();
		expect(output).toContain('answer-pressure');
		expect(output.match(/"finish_reason":"stop"/g)).toHaveLength(1);
		expect(output.match(/data: \[DONE\]/g)).toHaveLength(1);
		expect(output.endsWith('data: [DONE]\n\n')).toBe(true);
		expect(output.split('\n\n').filter(Boolean).length).toBeLessThan(8);
		expect(upstream.cancel).toHaveBeenCalledOnce();
		expect(upstream.body.locked).toBe(false);
		expect(response.body!.locked).toBe(false);
		expect(vi.getTimerCount()).toBe(0);
	});
});
