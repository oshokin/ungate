import { logger } from 'src/utils/logger';

import { AssistantTextExtractor } from './stream-assistant-text';
import { StreamDiagnostics } from './stream-diagnostics';
import { StreamChunkMapper } from './stream-openai-chunks';

import type { StreamProcessResult, StreamState } from './stream-state';

/** Provider error text retained in logs and the OpenAI-compatible response. */
const MAX_STREAM_ERROR_MESSAGE_CHARS = 1_000;

export class ResponsesEventRouter {
	static route(state: StreamState, payload: Record<string, unknown>, results: StreamProcessResult[]): void {
		if (state.completed) return;
		const kind = payload?.type as string | undefined;
		StreamDiagnostics.noteKind(state, kind);

		if (this.handleCreatedEvent(state, payload, kind)) {
			return;
		}

		if (this.handleOutputItemAddedEvent(state, payload, kind)) {
			return;
		}

		if (this.handleArgumentsDeltaEvent(state, payload, kind, results)) {
			return;
		}

		if (this.handleOutputTextDeltaEvent(state, payload, kind, results)) {
			return;
		}

		if (this.handleOutputTextDoneEvent(state, payload, kind, results)) {
			return;
		}

		if (this.handleOutputItemDoneEvent(state, payload, kind, results)) {
			return;
		}

		this.handleCompletedEvent(state, payload, kind, results);
	}

	private static handleCreatedEvent(state: StreamState, payload: Record<string, unknown>, kind: string | undefined): boolean {
		if (kind !== 'response.created') {
			return false;
		}

		const response = payload.response as Record<string, unknown> | undefined;

		if (typeof response?.id !== 'string' || response.id.length === 0) {
			return true;
		}

		state.id = `chatcmpl-${response.id.replace(/^resp_/, '')}`;

		return true;
	}

	private static handleOutputItemAddedEvent(
		state: StreamState,
		payload: Record<string, unknown>,
		kind: string | undefined
	): boolean {
		if (kind !== 'response.output_item.added') {
			return false;
		}

		if (!payload.item || typeof payload.item !== 'object') {
			return true;
		}

		const addedItem = payload.item as Record<string, unknown>;
		StreamDiagnostics.bumpOutputItem(state.outputItemTypeAdded, addedItem);

		if (addedItem.type === 'function_call' || addedItem.type === 'custom_tool_call') {
			const outputIndex = StreamChunkMapper.outputIndex(payload) ?? state.toolCallIndex;
			const nameRaw = StreamChunkMapper.toolName(addedItem);
			const callId =
				(typeof addedItem.call_id === 'string' && addedItem.call_id) ||
				(typeof addedItem.id === 'string' && addedItem.id) ||
				`call_${Date.now()}_${outputIndex}`;

			state.pendingFunctionCalls.set(outputIndex, {
				callId,
				// Responses output indices include reasoning/message items; chat indices do not.
				openAiIndex: state.toolCallIndex++,
				argsBuffer: '',
				deferred: true,
				name: nameRaw
			});
			state.toolCallsSeen = true;
		}

		return true;
	}

	private static handleArgumentsDeltaEvent(
		state: StreamState,
		payload: Record<string, unknown>,
		kind: string | undefined,
		results: StreamProcessResult[]
	): boolean {
		if (kind !== 'response.function_call_arguments.delta' && kind !== 'response.custom_tool_call_input.delta') {
			return false;
		}

		const outIdx = StreamChunkMapper.outputIndex(payload);

		if (outIdx === undefined) {
			logger.warn(`[Codex tool] ${kind} missing output_index/item_index keys=`, Object.keys(payload).join(','));

			return true;
		}

		const deltaStr = this.readArgumentsDelta(payload.delta);

		if (!deltaStr) {
			return true;
		}

		const pending = state.pendingFunctionCalls.get(outIdx);

		if (!pending) {
			logger.warn(`[Codex tool] arguments.delta outIdx=${outIdx} but no matching output_item.added (index mismatch?)`);

			return true;
		}

		if (Buffer.byteLength(pending.argsBuffer, 'utf8') + Buffer.byteLength(deltaStr, 'utf8') > state.maxToolArgumentBytes) {
			throw new Error(`Codex tool arguments exceeded ${state.maxToolArgumentBytes} bytes`);
		}
		pending.argsBuffer += deltaStr;

		if (pending.deferred) {
			return true;
		}

		const argDelta: Record<string, unknown> = {
			tool_calls: [{ index: pending.openAiIndex, function: { arguments: deltaStr } }]
		};

		this.pushAssistantChunk(state, results, argDelta);

		return true;
	}

	private static handleOutputTextDeltaEvent(
		state: StreamState,
		payload: Record<string, unknown>,
		kind: string | undefined,
		results: StreamProcessResult[]
	): boolean {
		if (kind !== 'response.output_text.delta') {
			return false;
		}

		const text = AssistantTextExtractor.fromDelta(payload);

		if (text) {
			state.sawTextDelta = true;
			this.pushAssistantChunk(state, results, { content: text });
		}

		return true;
	}

	private static handleOutputTextDoneEvent(
		state: StreamState,
		payload: Record<string, unknown>,
		kind: string | undefined,
		results: StreamProcessResult[]
	): boolean {
		if (kind !== 'response.output_text.done') {
			return false;
		}

		if (typeof payload.text === 'string' && payload.text.length > 0 && !state.sawTextDelta) {
			state.sawTextDelta = true;
			this.pushAssistantChunk(state, results, { content: payload.text });
		}

		return true;
	}

	private static handleOutputItemDoneEvent(
		state: StreamState,
		payload: Record<string, unknown>,
		kind: string | undefined,
		results: StreamProcessResult[]
	): boolean {
		if (kind !== 'response.output_item.done') {
			return false;
		}

		if (!payload.item || typeof payload.item !== 'object') {
			return true;
		}

		const item = payload.item as Record<string, unknown>;
		StreamDiagnostics.bumpOutputItem(state.outputItemTypeDone, item);

		const itemId =
			(typeof item.id === 'string' && item.id) ||
			(typeof item.call_id === 'string' && item.call_id) ||
			`${String(item.type)}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;

		if (state.processedItemIds.has(itemId)) {
			return true;
		}

		state.processedItemIds.add(itemId);

		if (item.type === 'message' && item.role === 'assistant' && !state.sawTextDelta) {
			const text = AssistantTextExtractor.fromOutputItem(item);

			if (text) {
				state.sawTextDelta = true;
				this.pushAssistantChunk(state, results, { content: text });
			}

			return true;
		}

		if (item.type === 'function_call' || item.type === 'custom_tool_call') {
			const roleSent = state.roleSent;
			// An item can finish before the response subsequently fails. Never expose
			// executable calls until the whole response has successfully completed.
			state.roleSent = true;
			try {
				this.handleDoneToolCall(state, payload, item, state.pendingToolResults);
			} finally {
				state.roleSent = roleSent;
			}
		}

		return true;
	}

	private static handleDoneToolCall(
		state: StreamState,
		payload: Record<string, unknown>,
		item: Record<string, unknown>,
		results: StreamProcessResult[]
	): void {
		const outputIndex = StreamChunkMapper.outputIndex(payload) ?? state.toolCallIndex;
		const pending = state.pendingFunctionCalls.get(outputIndex);
		const callId =
			(typeof item.call_id === 'string' && item.call_id.length > 0 && item.call_id) ||
			(typeof item.id === 'string' && item.id.length > 0 && item.id) ||
			(pending?.callId ?? `call_${state.toolCallIndex}`);
		const doneName = StreamChunkMapper.toolName(item);
		const argsStr = StreamChunkMapper.toolArgs(item);
		if (Buffer.byteLength(argsStr, 'utf8') > state.maxToolArgumentBytes) {
			throw new Error(`Codex tool arguments exceeded ${state.maxToolArgumentBytes} bytes`);
		}

		if (pending) {
			state.pendingFunctionCalls.delete(outputIndex);
			state.toolCallsSeen = true;
			const openIdx = pending.openAiIndex;
			const buffered = pending.argsBuffer;

			if (pending.deferred) {
				const fnName = doneName || (pending.name ?? 'unknown');
				const combinedArgs = argsStr || buffered;
				const fcDelta: Record<string, unknown> = {
					tool_calls: [
						{
							index: openIdx,
							id: callId,
							type: 'function',
							function: { name: fnName, arguments: combinedArgs }
						}
					]
				};

				this.pushAssistantChunk(state, results, fcDelta);
				state.toolCallIndex = Math.max(state.toolCallIndex, openIdx + 1);
			} else {
				state.toolCallIndex = Math.max(state.toolCallIndex, openIdx + 1);

				if (argsStr.length > 0 && buffered.length === 0) {
					const delta: Record<string, unknown> = {
						tool_calls: [{ index: openIdx, function: { arguments: argsStr } }]
					};
					results.push({ type: 'chunk', data: StreamChunkMapper.chunk(state, delta, null) });
				}
			}

			return;
		}

		StreamChunkMapper.emitToolCalls(state, item, results);
	}

	private static handleCompletedEvent(
		state: StreamState,
		payload: Record<string, unknown>,
		kind: string | undefined,
		results: StreamProcessResult[]
	): void {
		if (kind !== 'response.completed' && kind !== 'response.incomplete' && kind !== 'response.failed' && kind !== 'error') {
			return;
		}

		const resp = payload.response as Record<string, unknown> | undefined;
		if (kind === 'response.failed' || kind === 'error') {
			const error = this.extractStreamError(payload, resp);
			logger.error(
				`ChatGPT Codex stream error: event=${kind} type=${error.type}${error.code ? ` code=${error.code}` : ''} message=${JSON.stringify(error.message)}`
			);
			state.pendingFunctionCalls.clear();
			state.pendingToolResults.length = 0;
			state.error = error;
			state.completed = true;
			state.successfulCompletion = false;
			results.push({ type: 'error', data: { error } });
			results.push({ type: 'done' });

			return;
		}

		if (!state.sawTextDelta && !state.toolCallsSeen) {
			const fallbackText = AssistantTextExtractor.fromResponseOutput(resp);

			if (fallbackText) {
				state.sawTextDelta = true;
				this.pushAssistantChunk(state, results, { content: fallbackText });
			}
		}

		const usage = resp?.usage as Record<string, number> | undefined;
		let finish: 'tool_calls' | 'stop' | 'length' | 'content_filter' = 'stop';

		if (state.toolCallsSeen) {
			finish = 'tool_calls';
		}

		if (kind !== 'response.completed' || state.pendingFunctionCalls.size > 0) finish = 'length';
		if (kind === 'response.incomplete') {
			const details = resp?.incomplete_details as Record<string, unknown> | undefined;
			if (details?.reason === 'content_filter') finish = 'content_filter';
		}
		state.pendingFunctionCalls.clear();
		state.completed = true;
		state.successfulCompletion = kind === 'response.completed' && finish !== 'length';
		if (state.successfulCompletion) {
			if (state.pendingToolResults.length && !state.roleSent) {
				this.pushAssistantChunk(state, results, {});
			}
			results.push(...state.pendingToolResults);
		}
		state.pendingToolResults.length = 0;
		const mappedUsage = StreamDiagnostics.mapUsage(usage);
		state.usage = mappedUsage;

		results.push({ type: 'chunk', data: StreamChunkMapper.chunk(state, {}, finish, mappedUsage) });
		results.push({ type: 'done' });
	}

	private static extractStreamError(
		payload: Record<string, unknown>,
		response: Record<string, unknown> | undefined
	): { message: string; type: string; code?: string } {
		const responseError = response?.error;
		const statusDetails =
			response?.status_details && typeof response.status_details === 'object'
				? (response.status_details as Record<string, unknown>)
				: undefined;
		const statusDetailsError =
			statusDetails?.error && typeof statusDetails.error === 'object'
				? (statusDetails.error as Record<string, unknown>)
				: statusDetails;
		const raw =
			payload.error && typeof payload.error === 'object'
				? (payload.error as Record<string, unknown>)
				: responseError && typeof responseError === 'object'
					? (responseError as Record<string, unknown>)
					: (statusDetailsError ?? payload);
		const code = typeof raw.code === 'string' && raw.code ? raw.code : undefined;
		const type =
			(typeof raw.type === 'string' && raw.type !== 'error' && raw.type) ||
			(typeof raw.error_type === 'string' && raw.error_type) ||
			'api_error';
		const message =
			(typeof raw.message === 'string' && raw.message) ||
			(typeof raw.reason === 'string' && raw.reason) ||
			(typeof response?.status_details === 'string' && response.status_details) ||
			'ChatGPT Codex stream failed.';

		return {
			message: message.replace(/[\r\n\t]+/gu, ' ').slice(0, MAX_STREAM_ERROR_MESSAGE_CHARS),
			type,
			...(code ? { code } : {})
		};
	}

	private static readArgumentsDelta(rawArgDelta: unknown): string {
		if (typeof rawArgDelta === 'string') {
			return rawArgDelta;
		}

		if (typeof rawArgDelta === 'number' || typeof rawArgDelta === 'boolean') {
			return String(rawArgDelta);
		}

		if (rawArgDelta != null && typeof rawArgDelta === 'object') {
			const o = rawArgDelta as Record<string, unknown>;
			const nested = o.text ?? o.input ?? o.delta;

			if (typeof nested === 'string') {
				return nested;
			}
		}

		return '';
	}

	private static pushAssistantChunk(state: StreamState, results: StreamProcessResult[], delta: Record<string, unknown>): void {
		if (!state.roleSent) {
			delta.role = 'assistant';
			state.roleSent = true;
		}

		results.push({ type: 'chunk', data: StreamChunkMapper.chunk(state, delta, null) });
	}
}
