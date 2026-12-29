import { logger } from 'src/utils/logger';

/** Characters of a non-JSON Codex error body appended to the proxy error. */
const LOGGED_UPSTREAM_ERROR_CHARS = 500;

import { OpenAIOAuthService } from '../auth/openai/openai-oauth-service';
import { config } from '../config';
import { Settings } from '../database/app-settings';
import { fetchWithHeaderTimeout } from '../security/outbound-request';
import { SseKeepalive } from '../streaming/sse-keepalive';
import { readProviderBytes } from '../streaming/stream-timing';

import { ResponsesBodyBuilder } from './responses-input-normalizer/build-body';
import { ResponsesModelResolver } from './responses-input-normalizer/resolve-model';
import { ResponsesSseProcessor, StreamDiagnostics, StreamStateFactory } from './responses-stream-mapper';
import { CompletionAccumulator } from './responses-stream-mapper/completion-accumulator';
import { StreamChunkMapper } from './responses-stream-mapper/stream-openai-chunks';
import { codexLimitError, retryHeaders } from './retry-hints';

import type { OpenAIChatRequest } from '../types/openai';
import type { RequestContext } from '../types/proxy';

/** Codex `/responses` requires non-empty `instructions` (api_error otherwise). */
const CODEX_INSTRUCTIONS_FALLBACK =
	'You are a coding assistant integrated with the user editor. Follow the conversation and use tools when appropriate.';

/** Optional operator override for the Codex instructions field. */
const ENV_CHATGPT_INSTRUCTIONS = process.env.CHATGPT_INSTRUCTIONS?.trim();

interface ProxyOpenAiResult {
	response: Response;
	context: RequestContext;
}

export class OpenAiClient {
	static async proxy(body: OpenAIChatRequest, signal?: AbortSignal): Promise<ProxyOpenAiResult> {
		const startTime = Date.now();
		const model = body.model;
		const resolvedModel = ResponsesModelResolver.resolveModel(model);
		const normalizedModel = resolvedModel.model;
		const creds = await OpenAIOAuthService.getValidToken();

		if (!creds?.accessToken) {
			return this.authErrorResult(model, startTime, 'Not authenticated with OpenAI');
		}

		const accountId = creds.accountId;

		if (!accountId) {
			return this.authErrorResult(model, startTime, 'ChatGPT account id missing. Re-login to refresh your ChatGPT token.');
		}

		let response = await this.fetchCodexResponses(body, model, normalizedModel, creds.accessToken, accountId, signal);
		if (response.status === 401 && creds.refreshToken) {
			const refreshed = await OpenAIOAuthService.refreshToken(creds.refreshToken);
			if (refreshed?.accountId) {
				void response.body?.cancel().catch(() => {});
				response = await this.fetchCodexResponses(
					body,
					model,
					normalizedModel,
					refreshed.accessToken,
					refreshed.accountId,
					signal
				);
			}
		}

		if (!response.ok) {
			return this.upstreamErrorResult(response, model, startTime);
		}

		return this.successResult(body, response, model, normalizedModel, startTime);
	}

	private static authErrorResult(model: string, startTime: number, message: string): ProxyOpenAiResult {
		const errorResponse = new Response(JSON.stringify({ error: { message, type: 'authentication_error' } }), {
			status: 401,
			headers: { 'Content-Type': 'application/json' }
		});

		return {
			response: errorResponse,
			context: this.errorContext(model, startTime)
		};
	}

	private static async fetchCodexResponses(
		body: OpenAIChatRequest,
		model: string,
		normalizedModel: string,
		accessToken: string,
		accountId: string,
		signal?: AbortSignal
	): Promise<Response> {
		const rawExtraInstruction = Settings.get().extraInstruction;
		const extraInstruction = rawExtraInstruction ?? undefined;
		const buildResult = ResponsesBodyBuilder.buildBody(body, model, {
			extraInstruction,
			envInstructions: ENV_CHATGPT_INSTRUCTIONS,
			instructionsFallback: CODEX_INSTRUCTIONS_FALLBACK
		});
		const requestBody = buildResult.payload;
		const incomingToolCount = Array.isArray(body.tools) ? body.tools.length : 0;

		logger.log(
			`[Codex] upstreamModel=${model} chatMessages=${buildResult.debug.chatMessages} inputField=${buildResult.debug.inputField} codexItems=${buildResult.debug.codexItems} fromBodyInput=${buildResult.debug.fromBodyInput}`
		);

		logger.log(`OpenAI Codex proxy: ${model} → ${normalizedModel} tools=${incomingToolCount} stream=${body.stream ?? false}`);

		return fetchWithHeaderTimeout(
			`${config.openai.codexUrl}/responses`,
			{
				method: 'POST',
				headers: {
					'content-type': 'application/json',
					authorization: `Bearer ${accessToken}`,
					'chatgpt-account-id': accountId,
					originator: 'codex_cli_rs',
					accept: 'text/event-stream'
				},
				body: JSON.stringify(requestBody)
			},
			signal,
			'openai'
		);
	}

	private static async upstreamErrorResult(response: Response, model: string, startTime: number): Promise<ProxyOpenAiResult> {
		const errorText = await response.text();
		logger.error(`ChatGPT Codex upstream error: status=${response.status} bodyBytes=${Buffer.byteLength(errorText, 'utf8')}`);
		const error =
			response.status === 429
				? codexLimitError(errorText)
				: {
						message: response.status === 401 ? 'OAuth token invalid' : this.parseUpstreamError(response.status, errorText),
						type: 'api_error'
					};
		const errorResponse = new Response(JSON.stringify({ error }), {
			status: response.status,
			headers: { 'Content-Type': 'application/json', ...retryHeaders(response, 'openai') }
		});

		return {
			response: errorResponse,
			context: this.errorContext(model, startTime)
		};
	}

	private static parseUpstreamError(status: number, errorText: string): string {
		let errorMessage = `ChatGPT API error (${status})`;

		try {
			const errBody = JSON.parse(errorText) as {
				error?: { message?: string };
				message?: string;
				detail?: string;
			};

			if (errBody.error?.message) {
				errorMessage = errBody.error.message;
			} else if (errBody.message) {
				errorMessage = errBody.message;
			} else if (errBody.detail) {
				errorMessage = errBody.detail;
			}
		} catch {
			if (errorText.trim()) {
				errorMessage = `${errorMessage}: ${errorText.slice(0, LOGGED_UPSTREAM_ERROR_CHARS)}`;
			}
		}

		return errorMessage;
	}

	private static async successResult(
		body: OpenAIChatRequest,
		response: Response,
		model: string,
		normalizedModel: string,
		startTime: number
	): Promise<ProxyOpenAiResult> {
		const stream = body.stream ?? false;
		const state = StreamStateFactory.create(normalizedModel);

		if (stream) {
			const streamResponse = await this.prepareStreamResponse(response, state);

			return {
				response: streamResponse,
				context: this.openAiContext(model, startTime)
			};
		}

		const bufferedResponse = await this.bufferedResponse(response, state);

		return {
			response: bufferedResponse,
			context: this.openAiContext(model, startTime)
		};
	}

	private static async prepareStreamResponse(
		response: Response,
		state: ReturnType<typeof StreamStateFactory.create>
	): Promise<Response> {
		const reader = response.body!.getReader();
		const decoder = new TextDecoder();
		// Codex may accept HTTP headers and then reject the input in its first SSE events.
		// Keep those headers local until actual output starts so clients can classify the failure.
		const initialResults: ReturnType<typeof ResponsesSseProcessor.process> = [];
		try {
			while (!state.completed && !state.sawTextDelta && !state.toolCallsSeen) {
				const next = await readProviderBytes(reader);
				if (next.done) {
					initialResults.push(...ResponsesSseProcessor.flush(state, decoder.decode()));
					if (!state.completed) initialResults.push(...ResponsesSseProcessor.failTruncated(state));
					break;
				}
				initialResults.push(...ResponsesSseProcessor.process(state, decoder.decode(next.value, { stream: true })));
			}
		} catch {
			initialResults.push(...ResponsesSseProcessor.failTruncated(state));
		}
		if (state.error?.code === 'context_length_exceeded') {
			void reader.cancel().catch(() => {});
			reader.releaseLock();
			StreamDiagnostics.logFinished(state, 'stream');

			return new Response(JSON.stringify({ error: state.error }), {
				status: state.error.code === 'context_length_exceeded' ? 400 : 502,
				headers: { 'Content-Type': 'application/json' }
			});
		}

		return this.streamResponse(response, state, reader, decoder, initialResults);
	}

	private static streamResponse(
		response: Response,
		state: ReturnType<typeof StreamStateFactory.create>,
		reader = response.body!.getReader(),
		decoder = new TextDecoder(),
		initialResults: ReturnType<typeof ResponsesSseProcessor.process> = []
	): Response {
		let cancelled = false;
		let finalized = false;
		let doneEmitted = false;
		let cleanupPromise: Promise<void> | undefined;
		let keepalive: SseKeepalive | undefined;
		const cleanup = (reason?: unknown) => {
			keepalive?.stop();
			if (!cleanupPromise) {
				cleanupPromise = reader.cancel(reason).catch(() => {});
				// cancel synchronously closes the reader, even if the underlying
				// source's cancellation promise remains pending.
				reader.releaseLock();
				StreamDiagnostics.logFinished(state, 'stream');
			}

			return cleanupPromise;
		};
		const encoder = new TextEncoder();
		const streamBody = new ReadableStream({
			start(controller) {
				keepalive = new SseKeepalive(() => {
					if (cancelled || finalized || state.completed || (controller.desiredSize ?? 0) <= 0) return;
					const delta: Record<string, unknown> = { content: '' };
					if (!state.roleSent) {
						delta.role = 'assistant';
						state.roleSent = true;
					}
					controller.enqueue(encoder.encode(`data: ${JSON.stringify(StreamChunkMapper.chunk(state, delta, null))}\n\n`));
					keepalive?.touch();
				});
				keepalive.start();
			},
			async pull(controller) {
				if (cancelled || finalized) return;
				try {
					for (const result of initialResults.splice(0)) {
						controller.enqueue(
							encoder.encode(result.type === 'done' ? 'data: [DONE]\n\n' : `data: ${JSON.stringify(result.data)}\n\n`)
						);
						if (result.type === 'done') doneEmitted = true;
					}
					if (!state.completed && (controller.desiredSize ?? 0) <= 0) return;
					let done = false;
					let emitted = false;
					while (!done && !emitted && !state.completed) {
						const next = await readProviderBytes(reader);
						done = next.done;
						if (cancelled) return;
						if (!done) {
							for (const result of ResponsesSseProcessor.process(state, decoder.decode(next.value, { stream: true }))) {
								emitted = true;
								controller.enqueue(
									encoder.encode(result.type === 'done' ? 'data: [DONE]\n\n' : `data: ${JSON.stringify(result.data)}\n\n`)
								);
								if (result.type === 'done') doneEmitted = true;
							}
						}
					}
					if (!done && !state.completed) return;
					if (done && !state.completed) {
						for (const result of ResponsesSseProcessor.flush(state, decoder.decode())) {
							controller.enqueue(
								encoder.encode(result.type === 'done' ? 'data: [DONE]\n\n' : `data: ${JSON.stringify(result.data)}\n\n`)
							);
							if (result.type === 'done') doneEmitted = true;
						}
					}
					finalized = true;
					if (!state.completed) {
						for (const result of ResponsesSseProcessor.failTruncated(state)) {
							controller.enqueue(
								encoder.encode(result.type === 'done' ? 'data: [DONE]\n\n' : `data: ${JSON.stringify(result.data)}\n\n`)
							);
						}
					}
					// Provider cancellation is best-effort cleanup, not part of the SSE
					// completion contract: a stalled cancel must not keep HTTP open.
					void cleanup();
					if (!cancelled) controller.close();
				} catch {
					finalized = true;
					if (!cancelled) {
						// Never flush interrupted tool arguments or synthesize successful completion.
						for (const result of ResponsesSseProcessor.failTruncated(state)) {
							if (result.type !== 'done') controller.enqueue(encoder.encode(`data: ${JSON.stringify(result.data)}\n\n`));
						}
						if (!doneEmitted) controller.enqueue(encoder.encode('data: [DONE]\n\n'));
						void cleanup();
						if (!cancelled) controller.close();
					}
				} finally {
					keepalive?.touch();
					if (finalized) {
						void cleanup();
					}
				}
			},
			cancel(reason) {
				cancelled = true;

				void cleanup(reason);
			}
		});

		return new Response(streamBody, {
			status: 200,
			headers: { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' }
		});
	}

	private static async bufferedResponse(
		response: Response,
		state: ReturnType<typeof StreamStateFactory.create>
	): Promise<Response> {
		const accumulator = new CompletionAccumulator();
		const reader = response.body!.getReader();
		const decoder = new TextDecoder();

		try {
			while (!state.completed) {
				const { done, value } = await readProviderBytes(reader);

				if (done) {
					break;
				}

				const text = decoder.decode(value, { stream: true });
				const results = ResponsesSseProcessor.process(state, text);

				accumulator.consume(results);
			}

			accumulator.consume(ResponsesSseProcessor.flush(state, decoder.decode()));
			if (!state.completed) accumulator.consume(ResponsesSseProcessor.failTruncated(state));
		} catch {
			accumulator.consume(ResponsesSseProcessor.failTruncated(state));
		} finally {
			void reader.cancel().catch(() => {});
			reader.releaseLock();
			StreamDiagnostics.logFinished(state, 'buffer');
		}
		if (state.error) {
			return new Response(JSON.stringify({ error: state.error }), {
				status: state.error.code === 'context_length_exceeded' ? 400 : 502,
				headers: { 'Content-Type': 'application/json' }
			});
		}

		return new Response(JSON.stringify(accumulator.response(state)), {
			status: 200,
			headers: { 'Content-Type': 'application/json' }
		});
	}

	private static errorContext(model: string, startTime: number): RequestContext {
		return { model, source: 'error', startTime, reverseToolMapping: {}, inputTokens: 0, outputTokens: 0 };
	}

	private static openAiContext(model: string, startTime: number): RequestContext {
		return { model, source: 'openai', startTime, reverseToolMapping: {}, inputTokens: 0, outputTokens: 0 };
	}
}
