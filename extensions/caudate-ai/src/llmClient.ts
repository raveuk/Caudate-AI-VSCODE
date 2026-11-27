/*---------------------------------------------------------------------------------------------
 *  Copyright (c) 2026 Rave Manji (Caudate IDE). All rights reserved.
 *  Licensed under the MIT License.
 *--------------------------------------------------------------------------------------------*/

import { spawn } from 'child_process';
import * as fs from 'fs';
import * as http from 'http';
import * as https from 'https';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import {
	CaudateSettings,
	ChatMessageParam,
	ChatToolCall,
	DiscoveredModel,
	OpenAIToolSchema,
	ProviderId,
	TabProviderId,
} from './types';

const SECRET_API_KEY = 'caudate.openai.apiKey';

export interface StreamChatOptions {
	messages: ChatMessageParam[];
	tools?: OpenAIToolSchema[];
	temperature?: number;
	maxTokens?: number;
	providerOverride?: ProviderId;
	modelOverride?: string;
	signal?: AbortSignal;
	onDelta?: (delta: { text?: string; thinking?: string }) => void;
}

export interface StreamChatResult {
	text: string;
	thinking: string;
	toolCalls: ChatToolCall[];
	model: string;
	provider: ProviderId;
}

export interface CompletionOptions {
	prefix: string;
	suffix: string;
	languageId: string;
	fileName: string;
	signal?: AbortSignal;
}

function normalizeBaseUrl(url: string, fallback: string): string {
	const cleaned = (url || fallback).trim().replace(/\/+$/, '');
	return cleaned || fallback;
}

function formatBytes(bytes?: number): string | undefined {
	if (!bytes || !Number.isFinite(bytes)) {
		return undefined;
	}
	const gb = bytes / (1024 * 1024 * 1024);
	if (gb >= 1) {
		return `${gb.toFixed(1)} GB`;
	}
	const mb = bytes / (1024 * 1024);
	return `${mb.toFixed(0)} MB`;
}

export class CaudateLLMClient {
	private readonly _onDidChangeSettings = new vscode.EventEmitter<CaudateSettings>();
	public readonly onDidChangeSettings = this._onDidChangeSettings.event;
	private activeChatCount = 0;
	private readonly modelsWithoutTools = new Set<string>();
	private readonly contextLengthCache = new Map<string, number>();
	private startingOllamaPromise: Promise<boolean> | undefined;

	constructor(private readonly context: vscode.ExtensionContext) {}

	public isAgentBusy(): boolean {
		return this.activeChatCount > 0;
	}

	public async getApiKey(): Promise<string> {
		return (await this.context.secrets.get(SECRET_API_KEY)) ?? '';
	}

	public async setApiKey(apiKey: string): Promise<void> {
		const trimmed = apiKey.trim();
		if (!trimmed) {
			await this.context.secrets.delete(SECRET_API_KEY);
		} else {
			await this.context.secrets.store(SECRET_API_KEY, trimmed);
		}
		this._onDidChangeSettings.fire(await this.getSettings());
	}

	public async getSettings(): Promise<CaudateSettings> {
		const cfg = vscode.workspace.getConfiguration('caudate');
		const apiKey = await this.getApiKey();
		return {
			provider: cfg.get<ProviderId>('provider', 'ollama'),
			openaiBaseUrl: normalizeBaseUrl(cfg.get<string>('openai.baseUrl', 'https://api.openai.com/v1'), 'https://api.openai.com/v1'),
			openaiModel: cfg.get<string>('openai.model', 'gpt-4o'),
			hasApiKey: apiKey.length > 0,
			ollamaBaseUrl: normalizeBaseUrl(cfg.get<string>('ollama.baseUrl', 'http://localhost:11434'), 'http://localhost:11434'),
			ollamaModel: cfg.get<string>('ollama.model', 'qwen2.5-coder:7b'),
			lmstudioBaseUrl: normalizeBaseUrl(cfg.get<string>('lmstudio.baseUrl', 'http://localhost:1234/v1'), 'http://localhost:1234/v1'),
			lmstudioModel: cfg.get<string>('lmstudio.model', ''),
			tabEnabled: cfg.get<boolean>('tab.enabled', true),
			tabProvider: cfg.get<TabProviderId>('tab.provider', 'same'),
			tabModel: cfg.get<string>('tab.model', ''),
			tabDebounceMs: cfg.get<number>('tab.debounceMs', 320),
			nesEnabled: cfg.get<boolean>('tab.nesEnabled', true),
			embeddingModel: cfg.get<string>('index.embeddingModel', ''),
			agentMaxSteps: cfg.get<number>('agent.maxSteps', 16),
			autoApproveWrites: cfg.get<boolean>('agent.autoApproveWrites', true),
			autoApproveTerminal: cfg.get<boolean>('agent.autoApproveTerminal', false),
			commandAllowlist: cfg.get<string[]>('agent.commandAllowlist', ['git status', 'git diff', 'git log', 'npm test', 'pnpm test', 'pytest', 'dir', 'ls']),
			commandDenylist: cfg.get<string[]>('agent.commandDenylist', []),
			respectIgnoreFiles: cfg.get<boolean>('privacy.respectIgnoreFiles', true),
			maxContextTokens: cfg.get<number>('chat.maxContextTokens', 0),
			systemPrompt: cfg.get<string>('systemPrompt', ''),
		};
	}

	public async updateSettings(partial: Partial<CaudateSettings> & { apiKey?: string }): Promise<CaudateSettings> {
		const cfg = vscode.workspace.getConfiguration('caudate');
		const target = vscode.ConfigurationTarget.Global;

		if (partial.provider !== undefined) {
			await cfg.update('provider', partial.provider, target);
		}
		if (partial.openaiBaseUrl !== undefined) {
			await cfg.update('openai.baseUrl', normalizeBaseUrl(partial.openaiBaseUrl, 'https://api.openai.com/v1'), target);
		}
		if (partial.openaiModel !== undefined) {
			await cfg.update('openai.model', partial.openaiModel.trim(), target);
		}
		if (partial.apiKey !== undefined) {
			await this.setApiKey(partial.apiKey);
		}
		if (partial.ollamaBaseUrl !== undefined) {
			await cfg.update('ollama.baseUrl', normalizeBaseUrl(partial.ollamaBaseUrl, 'http://localhost:11434'), target);
		}
		if (partial.ollamaModel !== undefined) {
			await cfg.update('ollama.model', partial.ollamaModel.trim(), target);
		}
		if (partial.lmstudioBaseUrl !== undefined) {
			await cfg.update('lmstudio.baseUrl', normalizeBaseUrl(partial.lmstudioBaseUrl, 'http://localhost:1234/v1'), target);
		}
		if (partial.lmstudioModel !== undefined) {
			await cfg.update('lmstudio.model', partial.lmstudioModel.trim(), target);
		}
		if (partial.tabEnabled !== undefined) {
			await cfg.update('tab.enabled', partial.tabEnabled, target);
		}
		if (partial.tabProvider !== undefined) {
			await cfg.update('tab.provider', partial.tabProvider, target);
		}
		if (partial.tabModel !== undefined) {
			await cfg.update('tab.model', partial.tabModel.trim(), target);
		}
		if (partial.tabDebounceMs !== undefined) {
			await cfg.update('tab.debounceMs', Math.max(100, Math.min(2000, Number(partial.tabDebounceMs) || 320)), target);
		}
		if (partial.nesEnabled !== undefined) {
			await cfg.update('tab.nesEnabled', partial.nesEnabled, target);
		}
		if (partial.embeddingModel !== undefined) {
			await cfg.update('index.embeddingModel', partial.embeddingModel.trim(), target);
		}
		if (partial.agentMaxSteps !== undefined) {
			await cfg.update('agent.maxSteps', Math.max(1, Math.min(50, Number(partial.agentMaxSteps) || 16)), target);
		}
		if (partial.autoApproveWrites !== undefined) {
			await cfg.update('agent.autoApproveWrites', partial.autoApproveWrites, target);
		}
		if (partial.autoApproveTerminal !== undefined) {
			await cfg.update('agent.autoApproveTerminal', partial.autoApproveTerminal, target);
		}
		if (partial.commandAllowlist !== undefined) {
			await cfg.update('agent.commandAllowlist', partial.commandAllowlist, target);
		}
		if (partial.commandDenylist !== undefined) {
			await cfg.update('agent.commandDenylist', partial.commandDenylist, target);
		}
		if (partial.respectIgnoreFiles !== undefined) {
			await cfg.update('privacy.respectIgnoreFiles', partial.respectIgnoreFiles, target);
		}
		if (partial.maxContextTokens !== undefined) {
			await cfg.update('chat.maxContextTokens', Math.max(4000, Math.min(1_000_000, Number(partial.maxContextTokens) || 64000)), target);
		}
		if (partial.systemPrompt !== undefined) {
			await cfg.update('systemPrompt', partial.systemPrompt, target);
		}

		const updated = await this.getSettings();
		this._onDidChangeSettings.fire(updated);
		return updated;
	}

	public async embedText(text: string, modelOverride?: string): Promise<number[] | undefined> {
		const settings = await this.getSettings();
		const model = (modelOverride || settings.embeddingModel || '').trim();
		if (!model) {
			return undefined;
		}
		const controller = new AbortController();
		const timer = setTimeout(() => controller.abort(), 8000);
		try {
			if (settings.provider === 'ollama') {
				const base = normalizeBaseUrl(settings.ollamaBaseUrl, 'http://localhost:11434').replace(/\/v1$/, '');
				const res = await fetch(`${base}/api/embeddings`, {
					method: 'POST',
					headers: { 'Content-Type': 'application/json' },
					body: JSON.stringify({ model, prompt: text.slice(0, 4000) }),
					signal: controller.signal,
				});
				if (!res.ok) {
					return undefined;
				}
				const data = await res.json() as { embedding?: number[] };
				return Array.isArray(data.embedding) ? data.embedding : undefined;
			}

			const base = settings.provider === 'lmstudio'
				? normalizeBaseUrl(settings.lmstudioBaseUrl, 'http://localhost:1234/v1')
				: normalizeBaseUrl(settings.openaiBaseUrl, 'https://api.openai.com/v1');
			const v1Base = settings.provider === 'lmstudio' && !base.endsWith('/v1') ? `${base}/v1` : base;
			const headers: Record<string, string> = { 'Content-Type': 'application/json' };
			if (settings.provider === 'openai-compatible') {
				const key = await this.getApiKey();
				if (key) {
					headers['Authorization'] = `Bearer ${key}`;
				}
			}
			const res = await fetch(`${v1Base}/embeddings`, {
				method: 'POST',
				headers,
				body: JSON.stringify({ model, input: text.slice(0, 4000) }),
				signal: controller.signal,
			});
			if (!res.ok) {
				return undefined;
			}
			const data = await res.json() as { data?: Array<{ embedding?: number[] }> };
			return data.data?.[0]?.embedding;
		} catch {
			return undefined;
		} finally {
			clearTimeout(timer);
		}
	}

	public getActiveModelName(settings: CaudateSettings, providerOverride?: ProviderId): string {
		const provider = providerOverride ?? settings.provider;
		switch (provider) {
			case 'ollama':
				return settings.ollamaModel || 'qwen2.5-coder:7b';
			case 'lmstudio':
				return settings.lmstudioModel || 'local-model';
			case 'openai-compatible':
			default:
				return settings.openaiModel || 'gpt-4o';
		}
	}

	/**
	 * Auto-detects the active model's true context window (e.g. 131072 = 128K from Ollama /api/show
	 * or LM Studio /api/v0/models), unless the user set a manual override in caudate.chat.maxContextTokens.
	 */
	public async getModelContextLength(settingsOverride?: CaudateSettings): Promise<number> {
		const settings = settingsOverride ?? await this.getSettings();
		if (settings.maxContextTokens && settings.maxContextTokens > 0) {
			return settings.maxContextTokens;
		}
		const provider = settings.provider;
		const model = this.getActiveModelName(settings, provider);
		const cacheKey = `${provider}:${model}`;
		const cached = this.contextLengthCache.get(cacheKey);
		if (cached) {
			return cached;
		}

		let detected = 0;
		try {
			if (provider === 'ollama' && model) {
				const base = normalizeBaseUrl(settings.ollamaBaseUrl, 'http://localhost:11434').replace(/\/v1$/, '');
				const res = await fetch(`${base}/api/show`, {
					method: 'POST',
					headers: { 'Content-Type': 'application/json' },
					body: JSON.stringify({ name: model }),
					signal: AbortSignal.timeout(3000),
				});
				if (res.ok) {
					const data = await res.json() as {
						parameters?: string;
						model_info?: Record<string, unknown>;
					};
					// 1. Check explicit Modelfile num_ctx override if set
					if (typeof data.parameters === 'string') {
						const m = /\bnum_ctx\s+(\d+)/i.exec(data.parameters);
						if (m) {
							const n = parseInt(m[1], 10);
							if (n >= 2048) {
								detected = n;
							}
						}
					}
					// 2. Otherwise read exact GGUF <arch>.context_length from model_info
					if (!detected && data.model_info && typeof data.model_info === 'object') {
						for (const [k, v] of Object.entries(data.model_info)) {
							if (/\.context_length$/i.test(k) && typeof v === 'number' && v >= 2048) {
								detected = v;
								break;
							}
						}
					}
				}
			} else if (provider === 'lmstudio') {
				const base = normalizeBaseUrl(settings.lmstudioBaseUrl, 'http://localhost:1234/v1').replace(/\/v1$/, '');
				const res = await fetch(`${base}/api/v0/models`, { signal: AbortSignal.timeout(3000) });
				if (res.ok) {
					const data = await res.json() as {
						data?: Array<{ id?: string; loaded_context_length?: number; max_context_length?: number }>;
					};
					const match = (data.data ?? []).find(m => !model || model === 'local-model' || m.id === model);
					const ctx = match?.loaded_context_length || match?.max_context_length;
					if (typeof ctx === 'number' && ctx >= 2048) {
						detected = ctx;
					}
				}
			}
		} catch {
			// Fallback to model name inference if server unreachable
		}

		const finalCtx = detected || inferContextLengthFromModelName(model);
		if (detected || provider === 'openai-compatible') {
			this.contextLengthCache.set(cacheKey, finalCtx);
		}
		return finalCtx;
	}

	private async resolveEndpoint(settings: CaudateSettings, provider: ProviderId, modelOverride?: string): Promise<{
		chatUrl: string;
		headers: Record<string, string>;
		model: string;
	}> {
		const headers: Record<string, string> = {
			'Content-Type': 'application/json',
		};

		if (provider === 'ollama') {
			const base = normalizeBaseUrl(settings.ollamaBaseUrl, 'http://localhost:11434');
			const v1Base = base.endsWith('/v1') ? base : `${base}/v1`;
			let model = (modelOverride || settings.ollamaModel || '').trim();
			if (!model) {
				const models = await this.listModels('ollama').catch(() => []);
				model = models[0]?.id ?? 'qwen2.5-coder:7b';
			}
			return {
				chatUrl: `${v1Base}/chat/completions`,
				headers,
				model,
			};
		}

		if (provider === 'lmstudio') {
			const base = normalizeBaseUrl(settings.lmstudioBaseUrl, 'http://localhost:1234/v1');
			const v1Base = base.endsWith('/v1') ? base : `${base}/v1`;
			let model = (modelOverride || settings.lmstudioModel || '').trim();
			if (!model) {
				const models = await this.listModels('lmstudio').catch(() => []);
				model = models[0]?.id ?? 'local-model';
			}
			return {
				chatUrl: `${v1Base}/chat/completions`,
				headers,
				model,
			};
		}

		// openai-compatible
		const base = normalizeBaseUrl(settings.openaiBaseUrl, 'https://api.openai.com/v1');
		const apiKey = await this.getApiKey();
		if (apiKey) {
			headers['Authorization'] = `Bearer ${apiKey}`;
		}
		if (base.includes('openrouter.ai')) {
			headers['HTTP-Referer'] = 'https://github.com/raveuk/Caudate-AI-VSCODE';
			headers['X-Title'] = 'Caudate IDE';
		}
		const model = (modelOverride || settings.openaiModel || 'gpt-4o').trim();
		return {
			chatUrl: `${base}/chat/completions`,
			headers,
			model,
		};
	}

	public async listModels(provider: ProviderId): Promise<DiscoveredModel[]> {
		const settings = await this.getSettings();
		const controller = new AbortController();
		const timer = setTimeout(() => controller.abort(), 5000);

		try {
			if (provider === 'ollama') {
				const base = normalizeBaseUrl(settings.ollamaBaseUrl, 'http://localhost:11434').replace(/\/v1$/, '');
				const res = await fetch(`${base}/api/tags`, { signal: controller.signal });
				if (!res.ok) {
					throw new Error(`Ollama returned HTTP ${res.status}`);
				}
				const data = await res.json() as { models?: Array<{ name: string; size?: number }> };
				return (data.models ?? []).map(m => ({
					id: m.name,
					name: m.name,
					provider: 'ollama' as const,
					size: formatBytes(m.size),
				}));
			}

			if (provider === 'lmstudio') {
				const base = normalizeBaseUrl(settings.lmstudioBaseUrl, 'http://localhost:1234/v1');
				const v1Base = base.endsWith('/v1') ? base : `${base}/v1`;
				const res = await fetch(`${v1Base}/models`, { signal: controller.signal });
				if (!res.ok) {
					throw new Error(`LM Studio returned HTTP ${res.status}`);
				}
				const data = await res.json() as { data?: Array<{ id: string }> };
				return (data.data ?? []).map(m => ({
					id: m.id,
					name: m.id,
					provider: 'lmstudio' as const,
				}));
			}

			// openai-compatible
			const base = normalizeBaseUrl(settings.openaiBaseUrl, 'https://api.openai.com/v1');
			const apiKey = await this.getApiKey();
			const headers: Record<string, string> = {};
			if (apiKey) {
				headers['Authorization'] = `Bearer ${apiKey}`;
			}
			const res = await fetch(`${base}/models`, { headers, signal: controller.signal });
			if (!res.ok) {
				throw new Error(`Provider returned HTTP ${res.status}`);
			}
			const data = await res.json() as { data?: Array<{ id: string }> };
			return (data.data ?? [])
				.map(m => ({
					id: m.id,
					name: m.id,
					provider: 'openai-compatible' as const,
				}))
				.sort((a, b) => a.id.localeCompare(b.id))
				.slice(0, 120);
		} finally {
			clearTimeout(timer);
		}
	}

	public async testConnection(provider: ProviderId): Promise<{ ok: boolean; models: DiscoveredModel[]; message: string }> {
		try {
			const models = await this.listModels(provider);
			return {
				ok: true,
				models,
				message: models.length > 0
					? `Connected (${models.length} model${models.length === 1 ? '' : 's'} available)`
					: 'Connected (no models currently loaded)',
			};
		} catch (err) {
			// Auto-start local Ollama server if it isn't running yet!
			if (provider === 'ollama') {
				const settings = await this.getSettings();
				const base = normalizeBaseUrl(settings.ollamaBaseUrl, 'http://localhost:11434').replace(/\/v1$/, '');
				const started = await this.ensureOllamaRunning(base);
				if (started) {
					try {
						const models = await this.listModels('ollama');
						return {
							ok: true,
							models,
							message: models.length > 0
								? `Started Ollama & connected (${models.length} model${models.length === 1 ? '' : 's'} available)`
								: 'Started Ollama & connected (no models installed yet)',
						};
					} catch (retryErr) {
						return {
							ok: false,
							models: [],
							message: retryErr instanceof Error ? retryErr.message : String(retryErr),
						};
					}
				}
			}
			const msg = err instanceof Error ? err.message : String(err);
			return {
				ok: false,
				models: [],
				message: msg,
			};
		}
	}

	private async ensureOllamaRunning(baseUrl: string, signal?: AbortSignal): Promise<boolean> {
		if (!isLocalhostUrl(baseUrl) || signal?.aborted) {
			return false;
		}
		if (this.startingOllamaPromise) {
			return await this.startingOllamaPromise;
		}
		this.startingOllamaPromise = (async () => {
			const exe = findOllamaExecutable();
			if (!exe) {
				return false;
			}
			let spawnFailed = false;
			try {
				const child = spawn(exe, ['serve'], {
					detached: true,
					stdio: 'ignore',
					windowsHide: true,
					shell: false,
				});
				child.on('error', () => {
					spawnFailed = true;
				});
				child.unref();
			} catch {
				return false;
			}
			// Wait up to 8 seconds for Ollama HTTP server to accept connections
			for (let i = 0; i < 20; i++) {
				if (spawnFailed || signal?.aborted) {
					return false;
				}
				await new Promise(r => setTimeout(r, 400));
				if (spawnFailed || signal?.aborted) {
					return false;
				}
				try {
					const probe = await fetch(`${baseUrl}/api/tags`, { signal: AbortSignal.timeout(1500) });
					if (probe.ok) {
						return true;
					}
				} catch {
					// Keep polling while Ollama boots
				}
			}
			return false;
		})();
		try {
			return await this.startingOllamaPromise;
		} finally {
			this.startingOllamaPromise = undefined;
		}
	}

	public async streamChat(options: StreamChatOptions): Promise<StreamChatResult> {
		this.activeChatCount++;
		const settings = await this.getSettings();
		const provider = options.providerOverride ?? settings.provider;
		const endpoint = await this.resolveEndpoint(settings, provider, options.modelOverride);

		const body: Record<string, unknown> = {
			model: endpoint.model,
			messages: options.messages,
			stream: true,
			temperature: options.temperature ?? 0.2,
		};
		if (options.maxTokens) {
			body.max_tokens = options.maxTokens;
		}
		if (options.tools && options.tools.length > 0 && !this.modelsWithoutTools.has(`${provider}:${endpoint.model}`)) {
			body.tools = options.tools;
			body.tool_choice = 'auto';
		}

		// Link external abort signal + inactivity watchdog.
		// Local Ollama/LM Studio models (17-80 GB) can take several minutes to cold-load into VRAM/RAM,
		// so give local providers generous headroom while still allowing instant user cancellation via Stop.
		const internalAbort = new AbortController();
		let timedOut = false;
		const onExternalAbort = () => internalAbort.abort();
		options.signal?.addEventListener('abort', onExternalAbort, { once: true });

		const isLocal = provider === 'ollama' || provider === 'lmstudio';
		const INITIAL_TIMEOUT_MS = isLocal ? 600_000 : 180_000;
		const CHUNK_TIMEOUT_MS = isLocal ? 300_000 : 120_000;
		let watchdog: ReturnType<typeof setTimeout> | undefined;
		const armWatchdog = (ms: number) => {
			if (watchdog) {
				clearTimeout(watchdog);
			}
			watchdog = setTimeout(() => {
				timedOut = true;
				internalAbort.abort();
			}, ms);
		};

		const doFetch = async (payloadBody: Record<string, unknown>, allowAutoStart = true): Promise<Response> => {
			armWatchdog(INITIAL_TIMEOUT_MS);
			try {
				const serialized = JSON.stringify(payloadBody);
				if (isLocal) {
					// Use Node http/https directly for local Ollama/LM Studio to bypass undici's 5-minute headersTimeout limit
					return await postLocalHttpStream(endpoint.chatUrl, endpoint.headers, serialized, internalAbort.signal);
				}
				return await fetch(endpoint.chatUrl, {
					method: 'POST',
					headers: endpoint.headers,
					body: serialized,
					signal: internalAbort.signal,
				});
			} catch (err) {
				if (options.signal?.aborted) {
					throw err;
				}
				if (timedOut) {
					throw new Error(`Timed out waiting for ${provider} (${endpoint.model}) after ${Math.round(INITIAL_TIMEOUT_MS / 1000)}s. Try a smaller/faster model (e.g. qwen2.5:latest) or check Ollama memory/GPU usage.`);
				}
				// Auto-start local Ollama server on connection failure and seamlessly retry
				if (allowAutoStart && provider === 'ollama') {
					const base = normalizeBaseUrl(settings.ollamaBaseUrl, 'http://localhost:11434').replace(/\/v1$/, '');
					const started = await this.ensureOllamaRunning(base, internalAbort.signal);
					if (started) {
						return await doFetch(payloadBody, false);
					}
				}
				const hint = provider === 'ollama'
					? 'Make sure Ollama is installed and running (`ollama serve`) at ' + settings.ollamaBaseUrl
					: provider === 'lmstudio'
						? 'Make sure LM Studio Local Server is started at ' + settings.lmstudioBaseUrl
						: 'Check your API Base URL and network connection.';
				throw new Error(`Could not reach ${provider} (${err instanceof Error ? err.message : String(err)}). ${hint}`);
			}
		};

		try {
			let response = await doFetch(body);

			// Graceful fallback if local model doesn't support `tools` parameter (Ollama may return 400 or 500)
			if (!response.ok && body.tools && (response.status === 400 || response.status === 500)) {
				const errText = await response.text().catch(() => '');
				if (/tool|function|template/i.test(errText)) {
					this.modelsWithoutTools.add(`${provider}:${endpoint.model}`);
					delete body.tools;
					delete body.tool_choice;
					response = await doFetch(body);
				} else {
					throw new Error(`HTTP ${response.status}: ${errText.slice(0, 400)}`);
				}
			}

			if (!response.ok) {
				const errText = await response.text().catch(() => '');
				throw new Error(`HTTP ${response.status} from ${provider}: ${errText.slice(0, 500)}`);
			}

			if (!response.body) {
				throw new Error('Empty response body from LLM server.');
			}

			const reader = response.body.getReader();
			const decoder = new TextDecoder('utf-8');

			let buffer = '';
			let fullText = '';
			let fullThinking = '';
			let insideThinkTag = false;
			let pendingTagBuf = '';
			const toolCallsList: Array<{ slot: number; id: string; name: string; arguments: string }> = [];
			const latestSlotByIncomingIndex = new Map<number, number>();

			const flushText = (s: string) => {
				if (!s) {
					return;
				}
				fullText += s;
				options.onDelta?.({ text: s });
			};
			const flushThinking = (s: string) => {
				if (!s) {
					return;
				}
				fullThinking += s;
				options.onDelta?.({ thinking: s });
			};

			const emitTextChunk = (rawChunk: string, flushEnd = false) => {
				let remaining = pendingTagBuf + rawChunk;
				pendingTagBuf = '';

				while (remaining.length > 0) {
					if (insideThinkTag) {
						const endIdx = remaining.indexOf('</think>');
						if (endIdx !== -1) {
							flushThinking(remaining.slice(0, endIdx));
							insideThinkTag = false;
							remaining = remaining.slice(endIdx + '</think>'.length);
						} else if (!flushEnd && remaining.includes('<')) {
							const lastLt = remaining.lastIndexOf('<');
							const tail = remaining.slice(lastLt);
							if ('</think>'.startsWith(tail)) {
								flushThinking(remaining.slice(0, lastLt));
								pendingTagBuf = tail;
								break;
							}
							flushThinking(remaining);
							break;
						} else {
							flushThinking(remaining);
							break;
						}
					} else {
						const startIdx = remaining.indexOf('<think>');
						if (startIdx !== -1) {
							flushText(remaining.slice(0, startIdx));
							insideThinkTag = true;
							remaining = remaining.slice(startIdx + '<think>'.length);
						} else if (!flushEnd && remaining.includes('<')) {
							const lastLt = remaining.lastIndexOf('<');
							const tail = remaining.slice(lastLt);
							if ('<think>'.startsWith(tail)) {
								flushText(remaining.slice(0, lastLt));
								pendingTagBuf = tail;
								break;
							}
							flushText(remaining);
							break;
						} else {
							flushText(remaining);
							break;
						}
					}
				}
			};

			const processSseLine = (rawLine: string) => {
				const line = rawLine.trim();
				if (!line || line.startsWith(':') || !line.startsWith('data:')) {
					return;
				}
				const payload = line.slice(5).trim();
				if (payload === '[DONE]') {
					return;
				}

				let parsed: {
					choices?: Array<{
						delta?: {
							content?: string | null;
							reasoning_content?: string | null;
							reasoning?: string | null;
							tool_calls?: Array<{
								index?: number;
								id?: string;
								function?: {
									name?: string;
									arguments?: string;
								};
							}>;
						};
					}>;
				};
				try {
					parsed = JSON.parse(payload);
				} catch {
					return;
				}

				const delta = parsed.choices?.[0]?.delta;
				if (!delta) {
					return;
				}

				const reasoningChunk = delta.reasoning_content ?? delta.reasoning;
				if (reasoningChunk) {
					flushThinking(reasoningChunk);
				}

				if (delta.content) {
					emitTextChunk(delta.content);
				}

				if (Array.isArray(delta.tool_calls)) {
					for (let arrIdx = 0; arrIdx < delta.tool_calls.length; arrIdx++) {
						const tc = delta.tool_calls[arrIdx];
						const incomingIdx = typeof tc.index === 'number' ? tc.index : arrIdx;

						// Match existing tool call cleanly even when Ollama sends multiple calls reusing index 0
						let existing: { slot: number; id: string; name: string; arguments: string } | undefined;
						if (tc.id) {
							existing = toolCallsList.find(x => x.id === tc.id);
						} else {
							const mappedSlot = latestSlotByIncomingIndex.get(incomingIdx);
							if (mappedSlot !== undefined) {
								existing = toolCallsList[mappedSlot];
							}
						}

						if (existing && !tc.id && tc.function?.name && existing.name && isCompleteJsonObject(existing.arguments)) {
							existing = undefined;
						}

						if (!existing) {
							const newSlot = toolCallsList.length;
							toolCallsList.push({
								slot: newSlot,
								id: tc.id || `call_${newSlot}_${Date.now()}`,
								name: tc.function?.name || '',
								arguments: tc.function?.arguments || '',
							});
							latestSlotByIncomingIndex.set(incomingIdx, newSlot);
						} else {
							if (tc.id) {
								existing.id = tc.id;
							}
							if (tc.function?.name) {
								existing.name += tc.function.name;
							}
							if (tc.function?.arguments) {
								existing.arguments += tc.function.arguments;
							}
							latestSlotByIncomingIndex.set(incomingIdx, existing.slot);
						}
					}
				}
			};

			while (true) {
				armWatchdog(CHUNK_TIMEOUT_MS);
				let readResult: { value?: Uint8Array; done: boolean };
				try {
					readResult = await reader.read();
				} catch (err) {
					if (timedOut) {
						throw new Error(`Model stream stalled (no tokens received for ${CHUNK_TIMEOUT_MS / 1000}s). Try again or switch to a smaller/faster model.`);
					}
					throw err;
				}
				if (readResult.done) {
					buffer += decoder.decode();
					if (buffer.trim()) {
						for (const tailLine of buffer.split(/\r?\n/)) {
							processSseLine(tailLine);
						}
					}
					break;
				}
				buffer += decoder.decode(readResult.value, { stream: true });

				const lines = buffer.split(/\r?\n/);
				buffer = lines.pop() ?? '';

				for (const rawLine of lines) {
					processSseLine(rawLine);
				}
			}

			emitTextChunk('', true);

			let toolCalls: ChatToolCall[] = toolCallsList
				.filter(tc => tc.name.length > 0)
				.map(tc => ({ id: tc.id, name: tc.name.trim(), arguments: tc.arguments }));

			// Fallback: extract inline <tool_call>{"name":...,"arguments":...}</tool_call> blocks emitted by Qwen/GGUF models
			if (toolCalls.length === 0 && options.tools && options.tools.length > 0 && /<tool_call>/i.test(fullText)) {
				const extracted = extractInlineToolCalls(fullText);
				if (extracted.calls.length > 0) {
					toolCalls = extracted.calls;
					fullText = extracted.cleanedText;
				}
			}

			return {
				text: fullText,
				thinking: fullThinking,
				toolCalls,
				model: endpoint.model,
				provider,
			};
		} finally {
			if (watchdog) {
				clearTimeout(watchdog);
			}
			options.signal?.removeEventListener('abort', onExternalAbort);
			this.activeChatCount = Math.max(0, this.activeChatCount - 1);
		}
	}

	public async completeInline(options: CompletionOptions): Promise<string> {
		const settings = await this.getSettings();
		const provider: ProviderId = settings.tabProvider === 'same' ? settings.provider : settings.tabProvider;
		const modelOverride = settings.tabModel.trim() || undefined;

		// Fast 15s timeout for inline ghost-text autocomplete so typing never hangs on large models
		const ac = new AbortController();
		const onExtAbort = () => ac.abort();
		options.signal?.addEventListener('abort', onExtAbort, { once: true });
		const timer = setTimeout(() => ac.abort(), 15_000);

		try {
			// Fast native Ollama FIM endpoint (/api/generate with suffix) for genuine FIM-trained code models
			if (provider === 'ollama') {
				const base = normalizeBaseUrl(settings.ollamaBaseUrl, 'http://localhost:11434').replace(/\/v1$/, '');
				const model = modelOverride || settings.ollamaModel || 'qwen2.5-coder:7b';
				const isFimCapable = /(?:coder|starcoder|codellama|codestral|granite-code|deepseek-coder|qwen2\.5-coder)/i.test(model);

				if (isFimCapable) {
					const res = await fetch(`${base}/api/generate`, {
						method: 'POST',
						headers: { 'Content-Type': 'application/json' },
						signal: ac.signal,
						body: JSON.stringify({
							model,
							prompt: options.prefix,
							suffix: options.suffix,
							stream: false,
							think: false,
							options: {
								temperature: 0.1,
								num_predict: 128,
								stop: ['\n\n\n', '<|endoftext|>', '<|file_sep|>', '<|fim_pad|>', '```'],
							},
						}),
					});
					if (res.ok) {
						const data = await res.json() as { response?: string };
						return cleanCompletion(data.response ?? '', options.prefix, options.suffix);
					}
				}
			}

			// Universal chat-based inline completion (works with OpenAI, OpenRouter, DeepSeek, LM Studio, and any Ollama model)
			const result = await this.streamChat({
				providerOverride: provider,
				modelOverride,
				temperature: 0.1,
				maxTokens: 140,
				signal: ac.signal,
				messages: [
					{
						role: 'system',
						content:
							'You are an ultra-fast inline code autocomplete engine inside an IDE. ' +
							'Output ONLY the exact code that should be inserted at <CURSOR>. ' +
							'Do NOT wrap in markdown code fences, do NOT include <think> reasoning, do NOT explain, and do NOT repeat text already before <CURSOR> or after <CURSOR>. ' +
							'Keep completions concise (1 to 6 lines max).',
					},
					{
						role: 'user',
						content: `File: ${options.fileName} (${options.languageId})\n\n${options.prefix}<CURSOR>${options.suffix}`,
					},
				],
			});

			return cleanCompletion(result.text, options.prefix, options.suffix);
		} finally {
			clearTimeout(timer);
			options.signal?.removeEventListener('abort', onExtAbort);
		}
	}
}

export function cleanCompletion(raw: string, prefix = '', suffix = ''): string {
	// Strip any leaked <think>...</think> or unclosed <think>... reasoning tokens
	let text = raw.replace(/<think>[\s\S]*?<\/think>/gi, '').replace(/<think>[\s\S]*$/gi, '');
	// Strip accidental markdown fences
	const fenceMatch = /^```[a-zA-Z0-9_-]*\r?\n([\s\S]*?)\r?\n?```$/m.exec(text.trim());
	if (fenceMatch) {
		text = fenceMatch[1];
	}
	text = text.replace(/<CURSOR>/g, '');
	// Deduplicate accidental repetition of the current prefix line tail
	if (prefix) {
		const lastPrefixLine = prefix.split(/\r?\n/).pop() ?? '';
		if (lastPrefixLine.length >= 4 && text.startsWith(lastPrefixLine)) {
			text = text.slice(lastPrefixLine.length);
		}
	}
	// Deduplicate accidental repetition of the immediate suffix line head
	if (suffix) {
		const firstSuffixLine = suffix.split(/\r?\n/)[0] ?? '';
		if (firstSuffixLine.trim().length >= 3 && text.endsWith(firstSuffixLine)) {
			text = text.slice(0, text.length - firstSuffixLine.length);
		}
	}
	// Avoid returning pure whitespace or excessively long completions
	if (!text.trim()) {
		return '';
	}
	return text;
}

function isCompleteJsonObject(s: string): boolean {
	const t = s.trim();
	if (!t.startsWith('{') || !t.endsWith('}')) {
		return false;
	}
	try {
		JSON.parse(t);
		return true;
	} catch {
		return false;
	}
}

function extractInlineToolCalls(text: string): { calls: ChatToolCall[]; cleanedText: string } {
	const calls: ChatToolCall[] = [];
	const cleanedText = text.replace(/<tool_call>\s*([\s\S]*?)\s*<\/tool_call>/gi, (full, inner: string) => {
		try {
			const parsed = JSON.parse(inner.trim()) as { name?: string; arguments?: unknown };
			if (typeof parsed.name === 'string' && parsed.name.trim()) {
				const argsStr = typeof parsed.arguments === 'string'
					? parsed.arguments
					: JSON.stringify(parsed.arguments ?? {});
				calls.push({
					id: `inline_call_${calls.length}_${Date.now()}`,
					name: parsed.name.trim(),
					arguments: argsStr,
				});
				return '';
			}
		} catch {
			// Leave untouched if not valid JSON tool_call
		}
		return full;
	}).trim();
	return { calls, cleanedText };
}

function inferContextLengthFromModelName(model: string): number {
	const m = (model || '').toLowerCase();
	if (/gemini-2|gemini-1\.5|gpt-4\.1/.test(m)) {
		return 1_048_576; // 1M
	}
	if (/claude-3|claude-4|claude-(sonnet|opus|haiku)|^o[34](-|$)/.test(m)) {
		return 200_000; // 200k
	}
	if (/qwen3|gemma3|gemma4|gpt-4o|gpt-5|llama-?3\.[123]|llama-?4|deepseek|codestral|mistral-large|muse/.test(m)) {
		return 131_072; // 128k
	}
	if (/qwen2\.5|phi-?4/.test(m)) {
		return 32_768; // 32k
	}
	return 131_072; // 128k modern default
}

function isLocalhostUrl(rawUrl: string): boolean {
	try {
		const host = new URL(rawUrl).hostname.toLowerCase();
		return host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]';
	} catch {
		return false;
	}
}

function postLocalHttpStream(
	rawUrl: string,
	headers: Record<string, string>,
	body: string,
	signal: AbortSignal
): Promise<Response> {
	return new Promise<Response>((resolve, reject) => {
		if (signal.aborted) {
			reject(new Error('Aborted'));
			return;
		}
		const parsed = new URL(rawUrl);
		const transport = parsed.protocol === 'https:' ? https : http;
		const bodyBuf = Buffer.from(body, 'utf8');
		const req = transport.request(
			{
				protocol: parsed.protocol,
				hostname: parsed.hostname,
				port: parsed.port || (parsed.protocol === 'https:' ? 443 : 80),
				path: parsed.pathname + parsed.search,
				method: 'POST',
				headers: {
					...headers,
					'Content-Length': String(bodyBuf.byteLength),
				},
			},
			res => {
				let ended = false;
				let onStreamAbort: (() => void) | undefined;
				const stream = new ReadableStream<Uint8Array>({
					start(controller) {
						onStreamAbort = () => {
							res.destroy();
							try {
								controller.error(new Error('Aborted'));
							} catch {
								// Already closed
							}
						};
						if (signal.aborted) {
							onStreamAbort();
							return;
						}
						signal.addEventListener('abort', onStreamAbort, { once: true });
						res.on('data', (chunk: Buffer) => {
							try {
								controller.enqueue(new Uint8Array(chunk));
							} catch {
								// Stream already closed
							}
						});
						res.on('end', () => {
							ended = true;
							if (onStreamAbort) {
								signal.removeEventListener('abort', onStreamAbort);
							}
							try {
								controller.close();
							} catch {
								// Already closed
							}
						});
						res.on('close', () => {
							if (onStreamAbort) {
								signal.removeEventListener('abort', onStreamAbort);
							}
							if (!ended) {
								try {
									controller.error(new Error('Connection closed unexpectedly by local LLM server'));
								} catch {
									// Already closed
								}
							}
						});
						res.on('error', err => {
							ended = true;
							if (onStreamAbort) {
								signal.removeEventListener('abort', onStreamAbort);
							}
							try {
								controller.error(err);
							} catch {
								// Already closed
							}
						});
					},
					cancel() {
						if (onStreamAbort) {
							signal.removeEventListener('abort', onStreamAbort);
						}
						req.destroy();
						res.destroy();
					},
				});

				const respHeaders = new Headers();
				for (const [k, v] of Object.entries(res.headers)) {
					if (Array.isArray(v)) {
						respHeaders.set(k, v.join(', '));
					} else if (typeof v === 'string') {
						respHeaders.set(k, v);
					}
				}

				const rawStatus = res.statusCode ?? 500;
				const safeStatus = rawStatus >= 200 && rawStatus <= 599 ? rawStatus : 500;
				const bodyAllowed = safeStatus !== 204 && safeStatus !== 205 && safeStatus !== 304;
				try {
					resolve(new Response(bodyAllowed ? stream : null, {
						status: safeStatus,
						statusText: res.statusMessage ?? '',
						headers: respHeaders,
					}));
				} catch (err) {
					res.destroy();
					reject(err);
				}
			}
		);

		const onAbort = () => {
			req.destroy(new Error('Aborted'));
		};
		signal.addEventListener('abort', onAbort, { once: true });
		req.on('error', err => {
			signal.removeEventListener('abort', onAbort);
			reject(err);
		});
		req.on('response', () => {
			signal.removeEventListener('abort', onAbort);
		});
		req.setTimeout(0); // Controlled exclusively by our watchdog AbortSignal
		req.write(bodyBuf);
		req.end();
	});
}

function findOllamaExecutable(): string | undefined {
	if (process.platform === 'win32') {
		const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
		const candidates = [
			path.join(localAppData, 'Programs', 'Ollama', 'ollama.exe'),
			'C:\\Program Files\\Ollama\\ollama.exe',
		];
		for (const p of candidates) {
			if (fs.existsSync(p)) {
				return p;
			}
		}
		return 'ollama.exe';
	}
	const unixCandidates = ['/usr/local/bin/ollama', '/usr/bin/ollama', '/opt/homebrew/bin/ollama'];
	for (const p of unixCandidates) {
		if (fs.existsSync(p)) {
			return p;
		}
	}
	return 'ollama';
}
