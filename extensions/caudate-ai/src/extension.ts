/*---------------------------------------------------------------------------------------------
 *  Copyright (c) 2026 Rave Manji (Caudate IDE). All rights reserved.
 *  Licensed under the MIT License.
 *--------------------------------------------------------------------------------------------*/

import * as vscode from 'vscode';
import { CaudateDiffContentProvider, AgentToolExecutor } from './agentTools';
import { BuiltinBrowserAgent } from './browserAgent';
import { CaudateChatViewProvider } from './chatViewProvider';
import { StarterPacksAndSyncService } from './starterPacks';
import { CaudateGitSuite } from './gitSuite';
import { IgnoreAndSecurityService } from './ignoreService';
import { InlineEditController } from './inlineEdit';
import { CaudateLLMClient } from './llmClient';
import { McpClientManager } from './mcpClient';
import { NextEditPredictionController } from './nextEditPrediction';
import { CaudateQuickFixProvider } from './quickFixProvider';
import { RulesAndSkillsService } from './rulesAndSkills';
import { TabAutocompleteProvider } from './tabAutocomplete';
import { TerminalInlineController } from './terminalInline';
import { ProviderId } from './types';
import { SemanticVectorIndex } from './vectorIndex';
import { WorkspaceIndex } from './workspaceIndex';
import { ParallelWorktreeManager } from './worktreeManager';

export function activate(context: vscode.ExtensionContext): void {
	// One-time transparent migration from legacy pre-rebrand settings/secrets so existing users lose nothing
	void migrateLegacySettingsAndSecrets(context);

	const llm = new CaudateLLMClient(context);
	const ignoreService = new IgnoreAndSecurityService();
	const workspaceIndex = new WorkspaceIndex(ignoreService);
	const rulesService = new RulesAndSkillsService(context);
	const vectorIndex = new SemanticVectorIndex(llm, workspaceIndex);
	const mcpClient = new McpClientManager();
	const browserAgent = new BuiltinBrowserAgent();
	const diffProvider = new CaudateDiffContentProvider();
	const toolExecutor = new AgentToolExecutor(workspaceIndex, diffProvider, ignoreService, mcpClient, browserAgent, vectorIndex);
	const gitSuite = new CaudateGitSuite(llm, workspaceIndex);
	const worktreeManager = new ParallelWorktreeManager(llm, workspaceIndex);
	const starterPacks = new StarterPacksAndSyncService();
	const chatProvider = new CaudateChatViewProvider(
		context,
		llm,
		workspaceIndex,
		toolExecutor,
		ignoreService,
		rulesService,
		vectorIndex,
		mcpClient,
		gitSuite,
		worktreeManager,
		starterPacks
	);
	const inlineEdit = new InlineEditController(llm);
	const tabAutocomplete = new TabAutocompleteProvider(llm);
	const nextEditPrediction = new NextEditPredictionController(llm);
	const quickFixProvider = new CaudateQuickFixProvider(inlineEdit);
	const terminalInline = new TerminalInlineController(llm, workspaceIndex);

	// Load cached vector index and connect configured MCP servers silently in background
	void vectorIndex.loadCache();
	void mcpClient.reload(workspaceIndex.getWorkspaceRoot());

	// Bottom-right "Caudate" status bar indicator
	const caudateStatus = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 97);
	caudateStatus.command = 'caudate.focusChat';
	const refreshStatus = async () => {
		const s = await llm.getSettings();
		const model = llm.getActiveModelName(s);
		const providerLabel = s.provider === 'ollama'
			? 'Ollama'
			: s.provider === 'lmstudio'
				? 'LM Studio'
				: 'OpenAI API';
		const mcpCount = mcpClient.getStatuses().filter(m => m.status === 'connected').length;
		const mcpSuffix = mcpCount > 0 ? ` · ${mcpCount} MCP` : '';
		caudateStatus.text = `$(sparkle) Caudate (${model}${mcpSuffix})`;
		caudateStatus.tooltip = `Caudate AI · ${providerLabel} · Ctrl+L Agent · Ctrl+K Inline/Terminal Edit`;
	};
	void refreshStatus();
	caudateStatus.show();

	context.subscriptions.push(
		caudateStatus,
		inlineEdit,
		tabAutocomplete,
		nextEditPrediction,
		quickFixProvider,
		gitSuite,
		vectorIndex,
		mcpClient,
		browserAgent,
		llm.onDidChangeSettings(() => void refreshStatus()),
		vscode.workspace.registerTextDocumentContentProvider('caudate-diff', diffProvider),
		vscode.window.registerWebviewViewProvider(CaudateChatViewProvider.viewType, chatProvider, {
			webviewOptions: { retainContextWhenHidden: true },
		}),

		vscode.commands.registerCommand('caudate.focusChat', () => chatProvider.focus()),
		// Transparent compatibility aliases for pre-rebrand workbench watermark commands
		vscode.commands.registerCommand('aether.focusChat', () => chatProvider.focus()),
		vscode.commands.registerCommand('aether.openSettings', () => chatProvider.openPanelDrawer('settings')),
		vscode.commands.registerCommand('aether.openTabSettings', () => vscode.commands.executeCommand('caudate.openTabSettings')),
		vscode.commands.registerCommand('caudate.openComposer', () => chatProvider.focus('agent')),
		vscode.commands.registerCommand('caudate.newChat', () => chatProvider.startNewChat()),
		vscode.commands.registerCommand('caudate.openHistory', () => chatProvider.openPanelDrawer('history')),
		vscode.commands.registerCommand('caudate.openAgents', () => chatProvider.openPanelDrawer('agents')),
		vscode.commands.registerCommand('caudate.openNotepads', () => chatProvider.openPanelDrawer('notepads')),
		vscode.commands.registerCommand('caudate.openSettings', () => chatProvider.openPanelDrawer('settings')),
		vscode.commands.registerCommand('caudate.openPacks', () => chatProvider.openPanelDrawer('packs')),
		vscode.commands.registerCommand('caudate.checkForUpdates', async () => {
			const upd = await starterPacks.checkForUpdates();
			if (upd.error) {
				vscode.window.showWarningMessage(`Caudate IDE Update Check: ${upd.error}`);
				return;
			}
			if (upd.updateAvailable) {
				const pick = await vscode.window.showInformationMessage(
					`Caudate IDE v${upd.latestVersion} is available (current: v${upd.currentVersion}).`,
					'Download Update',
					'Release Notes'
				);
				if (pick === 'Download Update') {
					await vscode.env.openExternal(vscode.Uri.parse(upd.downloadUrl || upd.releaseUrl));
				} else if (pick === 'Release Notes') {
					await vscode.env.openExternal(vscode.Uri.parse(upd.releaseUrl));
				}
			} else {
				vscode.window.showInformationMessage(`Caudate IDE is up to date (v${upd.currentVersion}).`);
			}
		}),
		vscode.commands.registerCommand('caudate.addSelectionToChat', () => chatProvider.addActiveSelectionToChat()),
		vscode.commands.registerCommand('caudate.explainSelection', () =>
			chatProvider.addActiveSelectionToChat('Explain how this selected code works, including edge cases and potential bugs.')
		),
		vscode.commands.registerCommand('caudate.fixProblems', () => chatProvider.fixActiveFileProblems()),
		vscode.commands.registerCommand('caudate.quickFixDiagnostic', (uri: vscode.Uri, range: vscode.Range, msg: string) =>
			quickFixProvider.executeQuickFix(uri, range, msg)
		),

		vscode.commands.registerCommand('caudate.inlineEdit', () => inlineEdit.trigger()),
		vscode.commands.registerCommand('caudate.terminalInlineEdit', () => terminalInline.trigger()),
		vscode.commands.registerCommand('caudate.acceptInlineEdit', () => inlineEdit.accept()),
		vscode.commands.registerCommand('caudate.rejectInlineEdit', () => inlineEdit.reject()),
		vscode.commands.registerCommand('caudate.retryInlineEdit', () => inlineEdit.retry()),
		vscode.commands.registerCommand('caudate.acceptInlineHunk', (hunkId: string) => inlineEdit.acceptHunk(hunkId)),
		vscode.commands.registerCommand('caudate.rejectInlineHunk', (hunkId: string) => inlineEdit.rejectHunk(hunkId)),

		vscode.commands.registerCommand('caudate.acceptNes', () => nextEditPrediction.accept()),
		vscode.commands.registerCommand('caudate.dismissNes', () => nextEditPrediction.dismiss()),

		vscode.commands.registerCommand('caudate.generateCommitMessage', () => gitSuite.generateCommitMessage()),
		vscode.commands.registerCommand('caudate.reviewGitDiff', () => chatProvider.reviewGitDiff()),
		vscode.commands.registerCommand('caudate.resolveMergeConflict', (uri?: vscode.Uri, startLine?: number, endLine?: number) =>
			gitSuite.resolveMergeConflict(uri, startLine, endLine)
		),

		vscode.commands.registerCommand('caudate.rebuildVectorIndex', async () => {
			await vscode.window.withProgress(
				{ location: vscode.ProgressLocation.Notification, title: 'Caudate AI: Indexing codebase...' },
				async progress => {
					const st = await vectorIndex.rebuildIndex(m => progress.report({ message: m }));
					vscode.window.showInformationMessage(
						`Caudate Index complete: ${st.indexedFiles} files, ${st.indexedChunks} chunks (${st.usingEmbeddings ? `embeddings: ${st.embeddingModel}` : 'hybrid lexical'}).`
					);
				}
			);
		}),

		vscode.commands.registerCommand('caudate.editMcpConfig', () => mcpClient.openOrCreateConfig(workspaceIndex.getWorkspaceRoot())),

		vscode.commands.registerCommand('caudate.spawnWorktreeAgent', async () => {
			const taskPrompt = await vscode.window.showInputBox({
				title: 'Caudate AI · Spawn Parallel Git Worktree Agent',
				prompt: 'Describe the task to execute autonomously in an isolated git branch & worktree',
				placeHolder: 'e.g. Add unit tests for auth module and fix any edge cases',
			});
			if (taskPrompt && taskPrompt.trim()) {
				try {
					await worktreeManager.spawnTask(taskPrompt.trim());
					await chatProvider.openPanelDrawer('agents');
				} catch (err) {
					vscode.window.showErrorMessage(`Failed to spawn worktree agent: ${err instanceof Error ? err.message : String(err)}`);
				}
			}
		}),

		vscode.commands.registerCommand('caudate.toggleAutocomplete', async () => {
			const s = await llm.getSettings();
			await llm.updateSettings({ tabEnabled: !s.tabEnabled });
			vscode.window.showInformationMessage(`Caudate Tab Autocomplete ${!s.tabEnabled ? 'enabled' : 'disabled'}.`);
		}),

		vscode.commands.registerCommand('caudate.openTabSettings', async () => {
			const s = await llm.getSettings();
			const pick = await vscode.window.showQuickPick(
				[
					{ label: s.tabEnabled ? '$(circle-slash) Disable Tab Autocomplete' : '$(sparkle) Enable Tab Autocomplete', action: 'toggle' },
					{ label: s.nesEnabled ? '$(circle-slash) Disable Next Edit Prediction (NES)' : '$(arrow-right) Enable Next Edit Prediction (NES)', action: 'toggleNes' },
					{ label: '$(settings-gear) Configure Tab Provider & Model...', description: `${s.tabProvider === 'same' ? `Same (${s.provider})` : s.tabProvider}${s.tabModel ? ` · ${s.tabModel}` : ''}`, action: 'settings' },
					{ label: '$(symbol-event) Switch Active Chat / Agent Model...', description: llm.getActiveModelName(s), action: 'switchModel' },
				],
				{ title: 'Caudate Tab & NES Settings' }
			);
			if (!pick) {
				return;
			}
			if (pick.action === 'toggle') {
				await llm.updateSettings({ tabEnabled: !s.tabEnabled });
			} else if (pick.action === 'toggleNes') {
				await llm.updateSettings({ nesEnabled: !s.nesEnabled });
			} else if (pick.action === 'settings') {
				await chatProvider.openPanelDrawer('settings');
			} else if (pick.action === 'switchModel') {
				await vscode.commands.executeCommand('caudate.switchModel');
			}
		}),

		vscode.commands.registerCommand('caudate.switchModel', async () => {
			const s = await llm.getSettings();
			const providerPick = await vscode.window.showQuickPick<vscode.QuickPickItem & { provider: ProviderId }>(
				[
					{ label: '$(server) Ollama (Local)', description: s.ollamaBaseUrl, provider: 'ollama' },
					{ label: '$(vm) LM Studio (Local)', description: s.lmstudioBaseUrl, provider: 'lmstudio' },
					{ label: '$(cloud) OpenAI / Compatible API', description: s.openaiBaseUrl, provider: 'openai-compatible' },
				],
				{ title: 'Select AI Provider' }
			);
			if (!providerPick) {
				return;
			}
			await llm.updateSettings({ provider: providerPick.provider });

			const discovered = await llm.listModels(providerPick.provider).catch(() => []);
			if (discovered.length > 0) {
				const modelPick = await vscode.window.showQuickPick(
					discovered.map(m => ({ label: m.id, description: m.size })),
					{ title: `Select ${providerPick.label} Model` }
				);
				if (modelPick) {
					if (providerPick.provider === 'ollama') {
						await llm.updateSettings({ ollamaModel: modelPick.label });
					} else if (providerPick.provider === 'lmstudio') {
						await llm.updateSettings({ lmstudioModel: modelPick.label });
					} else {
						await llm.updateSettings({ openaiModel: modelPick.label });
					}
				}
			} else {
				const manual = await vscode.window.showInputBox({
					title: `Enter ${providerPick.provider} Model Name`,
					value: llm.getActiveModelName(s, providerPick.provider),
				});
				if (manual && manual.trim()) {
					if (providerPick.provider === 'ollama') {
						await llm.updateSettings({ ollamaModel: manual.trim() });
					} else if (providerPick.provider === 'lmstudio') {
						await llm.updateSettings({ lmstudioModel: manual.trim() });
					} else {
						await llm.updateSettings({ openaiModel: manual.trim() });
					}
				}
			}
		})
	);

	// Auto-focus Caudate AI Agent panel in the right sidebar on startup
	setTimeout(() => {
		void vscode.commands.executeCommand('caudate.chatView.focus');
	}, 500);

	// Non-intrusive background update check (once per 24h)
	const LAST_UPD_KEY = 'caudate.lastUpdateCheckAt';
	const lastChecked = context.globalState.get<number>(LAST_UPD_KEY, 0);
	if (Date.now() - lastChecked > 24 * 60 * 60 * 1000) {
		setTimeout(async () => {
			await context.globalState.update(LAST_UPD_KEY, Date.now());
			const upd = await starterPacks.checkForUpdates();
			if (upd.updateAvailable) {
				const pick = await vscode.window.showInformationMessage(
					`New Caudate IDE v${upd.latestVersion} is available!`,
					'Download Update',
					'Release Notes'
				);
				if (pick === 'Download Update') {
					await vscode.env.openExternal(vscode.Uri.parse(upd.downloadUrl || upd.releaseUrl));
				} else if (pick === 'Release Notes') {
					await vscode.env.openExternal(vscode.Uri.parse(upd.releaseUrl));
				}
			}
		}, 15_000);
	}
}

export function deactivate(): void {
	// Cleaned up via context.subscriptions
}

async function migrateLegacySettingsAndSecrets(context: vscode.ExtensionContext): Promise<void> {
	const MIGRATED_KEY = 'caudate.migratedLegacySettings.v1';
	if (context.globalState.get<boolean>(MIGRATED_KEY, false)) {
		return;
	}
	try {
		const legacyCfg = vscode.workspace.getConfiguration('aether');
		const newCfg = vscode.workspace.getConfiguration('caudate');
		const keys = [
			'provider', 'openai.baseUrl', 'openai.model',
			'ollama.baseUrl', 'ollama.model',
			'lmstudio.baseUrl', 'lmstudio.model',
			'tab.enabled', 'tab.nesEnabled', 'tab.provider', 'tab.model', 'tab.debounceMs',
			'index.embeddingModel', 'agent.maxSteps', 'agent.autoApproveWrites',
			'agent.autoApproveTerminal', 'agent.commandAllowlist', 'agent.commandDenylist',
			'privacy.respectIgnoreFiles', 'systemPrompt',
		];
		for (const key of keys) {
			const oldInfo = legacyCfg.inspect(key);
			const newInfo = newCfg.inspect(key);
			if (oldInfo?.globalValue !== undefined && newInfo?.globalValue === undefined) {
				await newCfg.update(key, oldInfo.globalValue, vscode.ConfigurationTarget.Global);
			}
		}
		const newKey = await context.secrets.get('caudate.openai.apiKey');
		if (!newKey) {
			const oldKey = await context.secrets.get('aether.openai.apiKey');
			if (oldKey) {
				await context.secrets.store('caudate.openai.apiKey', oldKey);
			}
		}
	} catch {
		// Non-fatal migration fallback
	} finally {
		await context.globalState.update(MIGRATED_KEY, true);
	}
}
