import { logger } from 'src/utils/logger';

import { OAuth } from '../auth/oauth';
import { config } from '../config';
import { ProviderSettings } from '../database/provider-settings';
import { fetchWithHeaderTimeout } from '../security/outbound-request';
import { ToolArgumentCoercer } from '../tools/argument-coercer';

import { RequestBuilder } from './request-builder';
import { retryHeaders } from './retry-hints';

import type { RequestSource, AnthropicRequest, AnthropicError } from '../types';
import type { ProxyResult } from '../types/proxy';

type RequestResult =
	| {
			success: true;
			response: Response;
			source: RequestSource;
			reverseToolMapping: Record<string, string>;
			toolSchemas: Record<string, Record<string, unknown>>;
	  }
	| { success: false; error: string; status: number; headers?: Record<string, string> };

async function makeClaudeCodeRequest(
	endpoint: string,
	body: AnthropicRequest,
	_headers: Record<string, string>,
	signal?: AbortSignal
): Promise<RequestResult> {
	const token = await OAuth.getValidToken();

	if (!token) {
		return { success: false, error: 'No valid OAuth token', status: 401 };
	}

	try {
		const preparedBody = RequestBuilder.prepareClaudeCodeBody(body, endpoint);
		const reverseToolMapping: Record<string, string> = {};
		// Tool names are forwarded unchanged, so the schema key is the name Cursor sent.
		const toolSchemas = ToolArgumentCoercer.collectSchemas(preparedBody.tools);

		const url = `${config.anthropic.apiUrl}${endpoint}?beta=true`;

		let response = await fetchWithHeaderTimeout(
			url,
			{
				method: 'POST',
				headers: RequestBuilder.getClaudeOAuthHeaders(token.accessToken),
				body: JSON.stringify(preparedBody)
			},
			signal,
			'claude'
		);

		if (response.status === 401) {
			logger.error('Claude Code 401 error');
			void response.body?.cancel().catch(() => {});

			const row = ProviderSettings.get('claude');

			if (row?.refreshToken) {
				logger.log('Attempting token refresh after 401...');
				const refreshed = await OAuth.refreshToken(row.refreshToken);

				if (refreshed) {
					response = await fetchWithHeaderTimeout(
						url,
						{
							method: 'POST',
							headers: RequestBuilder.getClaudeOAuthHeaders(refreshed.accessToken),
							body: JSON.stringify(preparedBody)
						},
						signal,
						'claude'
					);

					logger.log(`Retry after refresh: ${response.status}`);
				}
			}
		}

		if (response.status === 401) {
			void response.body?.cancel().catch(() => {});

			return { success: false, error: 'OAuth token invalid', status: 401 };
		}

		if (response.status === 429) {
			void response.body?.cancel().catch(() => {});

			return { success: false, error: 'Rate limited', status: 429, headers: retryHeaders(response, 'claude') };
		}

		if (response.status === 403) {
			logger.error('Claude Code 403 error');

			return { success: false, error: 'Permission denied', status: 403 };
		}

		if (response.status === 400) {
			const errorJson = await response
				.clone()
				.json()
				.catch(() => ({}));
			const errorBody = errorJson as { error?: { message?: string; type?: string } };
			const errorMessage = errorBody?.error?.message ?? '';
			logger.error('Claude Code API 400 error');

			if (errorMessage.includes('illegal value') || errorMessage.includes('invalid') || errorMessage.includes('argument')) {
				logger.rareError('Claude Code rejected request arguments', {
					messagesCount: preparedBody.messages?.length ?? 0,
					toolsCount: preparedBody.tools?.length ?? 0
				});
			}

			if (errorMessage.includes('only authorized for use with Claude Code')) {
				return { success: false, error: 'OAuth not authorized for API', status: 403 };
			}

			return { success: false, error: errorMessage || 'Bad request', status: 400 };
		}

		return { success: true, response, source: 'claude', reverseToolMapping, toolSchemas };
	} catch (error) {
		logger.error('Claude Code OAuth request failed');

		return { success: false, error: String(error), status: 500 };
	}
}

async function extractUsage(response: Response, stream: boolean): Promise<{ inputTokens: number; outputTokens: number }> {
	if (stream) {
		return { inputTokens: 0, outputTokens: 0 };
	}

	try {
		const json = await response.clone().json();
		const data = json as { usage?: { input_tokens?: number; output_tokens?: number } };
		const usage = data.usage ?? {};

		return {
			inputTokens: usage.input_tokens ?? 0,
			outputTokens: usage.output_tokens ?? 0
		};
	} catch {
		return { inputTokens: 0, outputTokens: 0 };
	}
}

export async function proxyRequest(
	endpoint: string,
	body: AnthropicRequest,
	headers: Record<string, string>,
	signal?: AbortSignal
): Promise<ProxyResult> {
	const startTime = Date.now();
	const model = body.model;
	const stream = body.stream ?? false;

	const claudeResult = await makeClaudeCodeRequest(endpoint, body, headers, signal);

	if (claudeResult.success) {
		logger.log('✓ Request served via Claude Code');

		const { inputTokens, outputTokens } = await extractUsage(claudeResult.response, stream);

		return {
			response: claudeResult.response,
			context: {
				model,
				source: claudeResult.source,
				startTime,
				reverseToolMapping: claudeResult.reverseToolMapping,
				toolSchemas: claudeResult.toolSchemas,
				inputTokens,
				outputTokens
			}
		};
	}

	const errorResponse: AnthropicError = {
		type: 'error',
		error: { type: claudeResult.status === 429 ? 'rate_limit_error' : 'api_error', message: claudeResult.error }
	};

	return {
		response: new Response(JSON.stringify(errorResponse), {
			status: claudeResult.status,
			headers: { 'Content-Type': 'application/json', ...claudeResult.headers }
		}),
		context: {
			model,
			source: 'error',
			startTime,
			reverseToolMapping: {},
			inputTokens: 0,
			outputTokens: 0
		}
	};
}
