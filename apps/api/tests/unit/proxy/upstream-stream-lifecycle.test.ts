import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('src/auth/openai/openai-oauth-service', () => ({ OpenAIOAuthService: {} }));
vi.mock('src/database/app-settings', () => ({ Settings: {} }));

import { OpenAiClient } from 'src/proxy/openai-client';
import { ResponsesSseProcessor, StreamStateFactory } from 'src/proxy/responses-stream-mapper';
import { MiniMaxStreamHandler } from 'src/streaming/minimax-stream-handler';
import { SseKeepalive } from 'src/streaming/sse-keepalive';

const encode = (event: unknown) => new TextEncoder().encode(`data: ${JSON.stringify(event)}\n\n`);
const decode = (value?: Uint8Array) => new TextDecoder().decode(value);
const context = { model: 'minimax', source: 'minimax' as const, startTime: 0, reverseToolMapping: {} };

function upstream() {
	let controller!: ReadableStreamDefaultController<Uint8Array>;
	const cancel = vi.fn();
	const body = new ReadableStream<Uint8Array>({
		start(c) {
			controller = c;
		},
		cancel
	});

	return { body, controller, cancel, response: new Response(body) };
}

function codex(response: Response) {
	// Exercise the transport independently of OAuth, which is outside this suite.
	return (
		OpenAiClient as unknown as {
			streamResponse(response: Response, state: ReturnType<typeof StreamStateFactory.create>): Response;
		}
	).streamResponse(response, StreamStateFactory.create('codex')).body!;
}

describe('upstream streaming lifecycle', () => {
	for (const provider of ['codex', 'minimax']) {
		const open = (response: Response) =>
			provider === 'codex'
				? codex(response)
				: MiniMaxStreamHandler.createStreamResponse(response, 'idle', 'minimax', context).stream;
		const text = (delta: string) =>
			encode(provider === 'codex' ? { type: 'response.output_text.delta', delta } : { choices: [{ delta: { content: delta } }] });
		const end = () =>
			provider === 'codex' ? encode({ type: 'response.completed', response: {} }) : new TextEncoder().encode('data: [DONE]\n\n');

		it(`terminates silent ${provider} despite heartbeats and stalled cancellation`, async () => {
			vi.useFakeTimers();
			const source = upstream();
			source.cancel.mockReturnValue(new Promise(() => {}));
			const output = new Response(open(source.response)).text();
			source.controller.enqueue(text('visible'));
			source.controller.enqueue(
				encode(
					provider === 'codex'
						? {
								type: 'response.output_item.done',
								item: { type: 'custom_tool_call', id: 'call', name: 'ApplyPatch', input: 'hidden' }
							}
						: {
								choices: [
									{
										delta: { tool_calls: [{ index: 0, id: 'call', function: { name: 'hidden', arguments: '{}' } }] },
										finish_reason: 'tool_calls'
									}
								]
							}
				)
			);
			await vi.advanceTimersByTimeAsync(179_999);
			expect(source.cancel).not.toHaveBeenCalled();
			source.controller.enqueue(new Uint8Array());
			await vi.advanceTimersByTimeAsync(1);
			expect(source.cancel).toHaveBeenCalledOnce();
			const result = await output;
			expect(result).toContain('visible');
			expect(result).toContain('"content":""');
			expect(result).toContain(provider === 'codex' ? 'truncated_stream' : '"finish_reason":"length"');
			expect(result).not.toMatch(/hidden|"tool_calls":/);
			expect(result.match(/data: \[DONE\]/g)).toHaveLength(1);
			expect(source.body.locked).toBe(false);
			expect(vi.getTimerCount()).toBe(0);
		});

		it(`renews ${provider} silence budget on provider traffic`, async () => {
			vi.useFakeTimers();
			const source = upstream();
			const output = new Response(open(source.response)).text();
			for (const delta of ['slow', 'healthy']) {
				await vi.advanceTimersByTimeAsync(170_000);
				source.controller.enqueue(text(delta));
			}
			source.controller.enqueue(end());
			const result = await output;
			expect(result).toContain('healthy');
			expect(result).toContain('"finish_reason":"stop"');
			expect(vi.getTimerCount()).toBe(0);
		});

		it(`resumes ${provider} after prolonged downstream backpressure`, async () => {
			vi.useFakeTimers();
			const source = upstream();
			const stream = open(source.response);
			for (let i = 0; i < 70; i++) source.controller.enqueue(text('queued'));
			await vi.advanceTimersByTimeAsync(360_000);
			expect(source.cancel).not.toHaveBeenCalled();
			source.controller.enqueue(end());
			const output = await new Response(stream).text();
			expect(output.match(/queued/g)).toHaveLength(70);
			expect(vi.getTimerCount()).toBe(0);
		});
	}

	afterEach(() => {
		vi.useRealTimers();
		vi.unstubAllEnvs();
	});

	it.each(['function_call', 'custom_tool_call'])('withholds completed %s until successful response completion', (type) => {
		for (const terminal of ['response.completed', 'response.incomplete', 'response.failed', 'error', 'eof', 'pending']) {
			const state = StreamStateFactory.create('codex');
			const item = { type, id: 'item', call_id: 'call', name: 'ApplyPatch', arguments: '{}', input: 'raw patch' };
			const process = (event: unknown) => ResponsesSseProcessor.process(state, decode(encode(event)));
			expect(process({ type: 'response.output_item.added', output_index: 0, item })).toEqual([]);
			expect(process({ type: 'response.output_item.done', output_index: 0, item })).toEqual([]);
			if (terminal === 'pending')
				process({ type: 'response.output_item.added', output_index: 1, item: { ...item, id: 'unfinished' } });
			const results =
				terminal === 'eof'
					? ResponsesSseProcessor.failTruncated(state)
					: process({ type: terminal === 'pending' ? 'response.completed' : terminal, response: {} });
			expect(JSON.stringify(results).includes('"tool_calls":')).toBe(terminal === 'response.completed');
			expect(results.filter((result) => result.type === 'done')).toHaveLength(1);
			expect(state.pendingToolResults).toEqual([]);
		}
	});

	it.each(['codex', 'minimax'])(
		'keeps withheld %s calls alive, bounds idle output, and cleans cancellation',
		async (provider) => {
			vi.useFakeTimers();
			const source = upstream();
			const stream =
				provider === 'codex'
					? codex(source.response)
					: MiniMaxStreamHandler.createStreamResponse(source.response, 'idle', 'minimax', context).stream;
			const reader = stream.getReader();
			if (provider === 'codex') {
				source.controller.enqueue(
					encode({
						type: 'response.output_item.added',
						output_index: 0,
						item: { type: 'function_call', name: 'Read', id: 'call' }
					})
				);
			} else {
				source.controller.enqueue(
					encode({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'call', function: { name: 'Read', arguments: '{' } }] } }] })
				);
				await reader.read(); // MiniMax's initial assistant role.
			}
			for (let i = 0; i < 10; i++) {
				const next = reader.read();
				await vi.advanceTimersByTimeAsync(15_000);
				const part = await next;
				const text = decode(part.value);
				expect(text).toContain('"content":""');
				expect(text).not.toContain('"tool_calls":');
			}
			await reader.cancel('client left');
			expect(source.cancel).toHaveBeenCalledExactlyOnceWith('client left');
			await vi.advanceTimersByTimeAsync(150_000);
			expect(source.body.locked).toBe(false);
			expect(vi.getTimerCount()).toBe(0);
		}
	);

	it.each(['codex', 'minimax'])('does not grow %s heartbeat queue under backpressure', async (provider) => {
		vi.useFakeTimers();
		const source = upstream();
		const stream =
			provider === 'codex'
				? codex(source.response)
				: MiniMaxStreamHandler.createStreamResponse(source.response, 'pressure', 'minimax', context).stream;
		await vi.advanceTimersByTimeAsync(150_000);
		const reader = stream.getReader();
		let count = 0;
		let pending = reader.read();
		while (count < 40) {
			let resolved = false;
			void pending.then(() => {
				resolved = true;
			});
			await vi.advanceTimersByTimeAsync(0);
			if (!resolved) break;
			await pending;
			count++;
			pending = reader.read();
		}
		expect(count).toBeGreaterThan(0);
		expect(count).toBeLessThan(12);
		await reader.cancel();
		await pending;
		expect(vi.getTimerCount()).toBe(0);
	});

	it('preserves Codex text before a failure without leaking completed tools', async () => {
		const source = upstream();
		const reader = codex(source.response).getReader();
		source.controller.enqueue(encode({ type: 'response.output_text.delta', delta: 'visible' }));
		const first = await reader.read();
		expect(decode(first.value)).toContain('visible');
		source.controller.enqueue(
			encode({
				type: 'response.output_item.done',
				item: { type: 'custom_tool_call', id: 'call', name: 'ApplyPatch', input: 'raw' }
			})
		);
		source.controller.enqueue(encode({ type: 'response.failed', response: { error: { message: 'failed later' } } }));
		let tail = '';
		while (true) {
			const next = await reader.read();
			if (next.done) break;
			tail += decode(next.value);
		}
		expect(tail).toContain('failed later');
		expect(tail).not.toContain('"tool_calls":');
		expect(tail.match(/data: \[DONE\]/g)).toHaveLength(1);
		expect(source.cancel).toHaveBeenCalledOnce();
		expect(source.body.locked).toBe(false);
	});

	it.each(['response.completed', 'response.failed'])(
		'closes Codex %s without waiting for upstream cancellation',
		async (type) => {
			let releaseCancel!: () => void;
			const cancel = vi.fn(
				() =>
					new Promise<void>((resolve) => {
						releaseCancel = resolve;
					})
			);
			const body = new ReadableStream<Uint8Array>({
				start(controller) {
					controller.enqueue(encode({ type, response: { error: { message: 'provider failed' } } }));
				},
				cancel
			});
			const reader = codex(new Response(body)).getReader();
			try {
				let output = '';
				while (!output.includes('data: [DONE]')) {
					const chunk = await reader.read();
					output += decode(chunk.value);
				}
				let closed = false;
				const end = reader.read().then((result) => {
					closed = result.done;
				});
				// Flush promise jobs only; no wall-clock timeout or generation deadline.
				for (let index = 0; index < 20; index++) await Promise.resolve();
				expect(cancel).toHaveBeenCalledOnce();
				expect(closed).toBe(true);
				await end;
				expect(body.locked).toBe(false);
			} finally {
				releaseCancel();
				await reader.cancel();
			}
		}
	);

	it.each(['codex', 'minimax'])('settles downstream cancellation even when %s cancellation stalls', async (provider) => {
		let releaseCancel!: () => void;
		const body = new ReadableStream<Uint8Array>({
			cancel() {
				return new Promise<void>((resolve) => {
					releaseCancel = resolve;
				});
			}
		});
		const response = new Response(body);
		const reader = (
			provider === 'codex'
				? codex(response)
				: MiniMaxStreamHandler.createStreamResponse(response, 'cancel', 'minimax', context).stream
		).getReader();
		try {
			const pendingRead = reader.read();
			let settled = false;
			const cancellation = reader.cancel('client left').then(() => {
				settled = true;
			});
			for (let index = 0; index < 20; index++) await Promise.resolve();
			expect(settled).toBe(true);
			const result = await pendingRead;
			expect(result).toEqual({ value: undefined, done: true });
			expect(body.locked).toBe(false);
			await cancellation;
		} finally {
			releaseCancel();
		}
	});

	it.each([false, true])('stops at MiniMax bare DONE (pending tools=%s)', async (tools) => {
		const source = upstream();
		const { stream } = MiniMaxStreamHandler.createStreamResponse(source.response, 'done', 'minimax', context);
		source.controller.enqueue(
			encode({
				choices: [
					{
						delta: tools
							? { tool_calls: [{ index: 0, id: 'call', function: { name: 'Read', arguments: '{}' } }] }
							: { content: 'hello' }
					}
				]
			})
		);
		source.controller.enqueue(new TextEncoder().encode('data: [DONE]\n\ndata: {bad}\n\n'));
		const output = await new Response(stream).text();
		expect(output).toContain(`"finish_reason":"${tools ? 'length' : 'stop'}"`);
		expect(output).not.toContain('"tool_calls":');
		expect(source.cancel).toHaveBeenCalledOnce();
		expect(source.body.locked).toBe(false);
	});

	it('resets heartbeat activity and validates timer bounds', async () => {
		vi.useFakeTimers();
		const emit = vi.fn();
		const heartbeat = new SseKeepalive(emit, 100);
		heartbeat.start();
		heartbeat.start();
		await vi.advanceTimersByTimeAsync(90);
		heartbeat.touch();
		await vi.advanceTimersByTimeAsync(20);
		expect(emit).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(90);
		expect(emit).toHaveBeenCalledOnce();
		heartbeat.stop();
		heartbeat.stop();
		expect(vi.getTimerCount()).toBe(0);
		for (const interval of [0, -1, NaN, Infinity, 2 ** 31]) expect(() => new SseKeepalive(emit, interval)).toThrow();
	});
});
