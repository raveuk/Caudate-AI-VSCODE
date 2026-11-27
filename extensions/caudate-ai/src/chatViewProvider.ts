/*---------------------------------------------------------------------------------------------
 *  Copyright (c) 2026 Rave Manji (Caudate IDE). All rights reserved.
 *  Licensed under the MIT License.
 *--------------------------------------------------------------------------------------------*/

import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { AgentToolExecutor } from './agentTools';
import { CaudateGitSuite } from './gitSuite';
import { IgnoreAndSecurityService } from './ignoreService';
import { CaudateLLMClient } from './llmClient';
import { McpClientManager } from './mcpClient';
import { RulesAndSkillsService } from './rulesAndSkills';
import { StarterPacksAndSyncService } from './starterPacks';
import {
	CaudateSettings,
	ArtifactCard,
	ChatMessageParam,
	ChatMode,
	ChatSession,
	ContextChip,
	DiscoveredModel,
	FileEditRecord,
	ImageAttachment,
	MessageContentPart,
	PROVIDER_PRESETS,
	ProviderId,
	ToolExecutionCard,
	UITurn,
} from './types';
import { SemanticVectorIndex } from './vectorIndex';
import { WorkspaceIndex } from './workspaceIndex';
import { ParallelWorktreeManager } from './worktreeManager';

const SESSIONS_KEY = 'caudate.chatSessions.v1';
const MAX_SESSIONS = 30;

interface ApprovalWaiter {
	resolve: (approved: boolean) => void;
}

type DrawerName = 'settings' | 'history' | 'agents' | 'notepads' | 'packs';

export class CaudateChatViewProvider implements vscode.WebviewViewProvider {
	public static readonly viewType = 'caudate.chatView';

	private view: vscode.WebviewView | undefined;
	private sessions: ChatSession[] = [];
	private activeSessionId: string;
	private activeAbort: AbortController | undefined;
	private pendingApprovals = new Map<string, ApprovalWaiter>();
	private activePendingApproval: { id: string; summary: string } | undefined;
	private discoveredModels: Partial<Record<ProviderId, DiscoveredModel[]>> = {};
	private pendingViewAction: DrawerName | undefined;
	private reviewIndex = 0;

	constructor(
		private readonly context: vscode.ExtensionContext,
		private readonly llm: CaudateLLMClient,
		private readonly workspaceIndex: WorkspaceIndex,
		private readonly toolExecutor: AgentToolExecutor,
		private readonly ignoreService: IgnoreAndSecurityService,
		private readonly rulesService: RulesAndSkillsService,
		private readonly vectorIndex: SemanticVectorIndex,
		private readonly mcpClient: McpClientManager,
		private readonly gitSuite: CaudateGitSuite,
		private readonly worktreeManager: ParallelWorktreeManager,
		private readonly starterPacks: StarterPacksAndSyncService
	) {
		const wsSessions = this.context.workspaceState.get<ChatSession[]>(SESSIONS_KEY, []);
		const globalFallback = this.context.globalState.get<ChatSession[]>(SESSIONS_KEY, []);
		const legacyWs = this.context.workspaceState.get<ChatSession[]>('aether.chatSessions.v1', []);
		const legacyGlobal = this.context.globalState.get<ChatSession[]>('aether.chatSessions.v1', []);
		this.sessions = wsSessions.length > 0
			? wsSessions
			: globalFallback.length > 0
				? globalFallback
				: legacyWs.length > 0
					? legacyWs
					: legacyGlobal;
		if (this.sessions.length === 0) {
			const fresh = createEmptySession('agent');
			this.sessions.push(fresh);
			this.activeSessionId = fresh.id;
		} else {
			this.activeSessionId = this.sessions[0].id;
		}

		this.llm.onDidChangeSettings(() => void this.pushState());
		this.vectorIndex.onDidUpdateStatus(() => void this.pushState());
		this.worktreeManager.onDidChange(() => void this.pushState());
		vscode.workspace.onDidChangeWorkspaceFolders(() => void this.pushState());
	}

	public resolveWebviewView(webviewView: vscode.WebviewView): void {
		this.view = webviewView;
		webviewView.webview.options = {
			enableScripts: true,
			localResourceRoots: [vscode.Uri.joinPath(this.context.extensionUri, 'media')],
		};
		webviewView.webview.html = this.buildHtml(webviewView.webview);

		webviewView.webview.onDidReceiveMessage(msg => {
			void this.handleMessage(msg);
		});

		webviewView.onDidDispose(() => {
			if (this.view === webviewView) {
				this.view = undefined;
			}
		});
	}

	public async focus(mode?: ChatMode): Promise<void> {
		await vscode.commands.executeCommand('caudate.chatView.focus');
		if (mode) {
			const session = this.getActiveSession();
			session.mode = mode;
			await this.saveSessions();
			await this.pushState();
		}
		this.post({ type: 'focusInput' });
	}

	public async openPanelDrawer(drawer: DrawerName): Promise<void> {
		this.pendingViewAction = drawer;
		await vscode.commands.executeCommand('caudate.chatView.focus');
		this.post({ type: 'openDrawer', drawer });
	}

	public async startNewChat(mode?: ChatMode): Promise<void> {
		this.stopGeneration();
		const targetMode = mode ?? this.getActiveSession().mode;
		const fresh = createEmptySession(targetMode);
		this.sessions.unshift(fresh);
		if (this.sessions.length > MAX_SESSIONS) {
			this.sessions.length = MAX_SESSIONS;
		}
		this.activeSessionId = fresh.id;
		await this.saveSessions();
		await this.pushState();
		this.post({ type: 'focusInput' });
	}

	public async addActiveSelectionToChat(autoPrompt?: string): Promise<void> {
		const editor = vscode.window.activeTextEditor;
		let chip: ContextChip | undefined;

		if (editor) {
			const root = this.workspaceIndex.getWorkspaceRoot();
			const rel = root
				? path.relative(root, editor.document.fileName).replace(/\\/g, '/')
				: path.basename(editor.document.fileName);
			const sel = editor.selection;
			if (!sel.isEmpty) {
				const startLine = sel.start.line + 1;
				const endLine = sel.end.line + 1;
				chip = {
					id: `sel_${Date.now()}`,
					kind: 'selection',
					label: `${path.basename(rel)}:${startLine}-${endLine}`,
					detail: rel,
					filePath: rel,
					startLine,
					endLine,
					content: editor.document.getText(sel),
				};
			} else {
				chip = {
					id: `file_${Date.now()}`,
					kind: 'file',
					label: path.basename(rel),
					detail: rel,
					filePath: rel,
				};
			}
		}

		await this.focus();
		if (chip) {
			this.post({ type: 'attachChip', chip });
		}
		if (autoPrompt) {
			this.post({ type: 'prefillPrompt', text: autoPrompt, autoSend: true });
		}
	}

	public async fixActiveFileProblems(): Promise<void> {
		const editor = vscode.window.activeTextEditor;
		const root = this.workspaceIndex.getWorkspaceRoot();
		const rel = editor && root
			? path.relative(root, editor.document.fileName).replace(/\\/g, '/')
			: editor ? path.basename(editor.document.fileName) : undefined;

		const diags = this.workspaceIndex.collectDiagnostics(rel);
		await this.focus('agent');
		const chip: ContextChip = {
			id: `prob_${Date.now()}`,
			kind: 'problems',
			label: rel ? `Problems (${path.basename(rel)})` : 'Workspace Problems',
			detail: rel,
			content: diags,
		};
		this.post({ type: 'attachChip', chip });
		this.post({
			type: 'prefillPrompt',
			text: rel
				? `Fix all diagnostics/problems in ${rel} without breaking existing behavior.`
				: 'Fix the reported diagnostics/problems in the workspace.',
			autoSend: true,
		});
	}

	public async reviewGitDiff(): Promise<void> {
		const gitCtx = await this.gitSuite.collectGitContext();
		await this.focus('ask');
		const chip: ContextChip = {
			id: `git_${Date.now()}`,
			kind: 'git',
			label: 'git diff',
			detail: 'Current branch status & diff',
			content: gitCtx,
		};
		this.post({ type: 'attachChip', chip });
		this.post({
			type: 'prefillPrompt',
			text: 'Perform a thorough AI code review of these Git changes. Identify bugs, security vulnerabilities, race conditions, missing edge cases, and concrete fixes.',
			autoSend: true,
		});
	}

	private getActiveSession(): ChatSession {
		let found = this.sessions.find(s => s.id === this.activeSessionId);
		if (!found) {
			found = createEmptySession('agent');
			this.sessions.unshift(found);
			this.activeSessionId = found.id;
		}
		return found;
	}

	private async saveSessions(): Promise<void> {
		const trimmed = this.sessions.slice(0, MAX_SESSIONS);
		await this.context.workspaceState.update(SESSIONS_KEY, trimmed);
		await this.context.globalState.update(SESSIONS_KEY, trimmed);
	}

	private post(message: unknown): void {
		void this.view?.webview.postMessage(message);
	}

	private estimateSessionTokens(session: ChatSession): number {
		let chars = (session.compactedSummary ?? '').length;
		for (const t of session.turns) {
			chars += (t.content ?? '').length + (t.thinking ?? '').length;
			for (const c of t.toolCards ?? []) {
				chars += (c.output ?? '').length;
			}
		}
		return Math.round(chars / 3.8);
	}

	private collectPendingEdits(session: ChatSession): FileEditRecord[] {
		const latestByPath = new Map<string, FileEditRecord>();
		for (const t of session.turns) {
			for (const c of t.toolCards ?? []) {
				if (c.editRecord && !c.editRecord.reverted && !c.editRecord.accepted) {
					latestByPath.set(c.editRecord.relativePath, c.editRecord);
				}
			}
		}
		return [...latestByPath.values()];
	}

	private async pushState(): Promise<void> {
		const settings = await this.llm.getSettings();
		const activeSession = this.getActiveSession();
		const activeEditor = vscode.window.activeTextEditor;
		const root = this.workspaceIndex.getWorkspaceRoot();
		const activeFile = activeEditor
			? (root ? path.relative(root, activeEditor.document.fileName).replace(/\\/g, '/') : path.basename(activeEditor.document.fileName))
			: undefined;
		const contextWindowTokens = await this.llm.getModelContextLength(settings);

		this.post({
			type: 'state',
			settings,
			contextWindowTokens,
			presets: PROVIDER_PRESETS,
			discoveredModels: this.discoveredModels,
			session: activeSession,
			sessions: this.sessions.map(s => ({
				id: s.id,
				title: s.title,
				updatedAt: s.updatedAt,
				turnCount: s.turns.length,
				mode: s.mode,
			})),
			activeFile,
			workspaceRoot: root ?? null,
			isStreaming: Boolean(this.activeAbort),
			pendingApproval: this.activePendingApproval ?? null,
			tokenEstimate: this.estimateSessionTokens(activeSession),
			pendingEdits: this.collectPendingEdits(activeSession),
			notepads: this.rulesService.getNotepads(),
			mcpServers: this.mcpClient.getStatuses(),
			vectorStatus: this.vectorIndex.getStatus(),
			worktreeTasks: this.worktreeManager.getTasks(),
			starterPacksInfo: this.starterPacks.getInfo(),
		});
	}

	private stopGeneration(): void {
		if (this.activeAbort) {
			this.activeAbort.abort();
			this.activeAbort = undefined;
		}
		for (const [, waiter] of this.pendingApprovals) {
			waiter.resolve(false);
		}
		this.pendingApprovals.clear();
		this.activePendingApproval = undefined;
		this.post({ type: 'pendingApproval', approval: null });
		this.post({ type: 'streaming', value: false });
	}

	private async handleMessage(msg: Record<string, unknown>): Promise<void> {
		const type = String(msg.type ?? '');
		switch (type) {
			case 'ready': {
				await this.pushState();
				const settings = await this.llm.getSettings();
				if (settings.provider === 'ollama' || settings.provider === 'lmstudio') {
					void this.refreshModels(settings.provider, true);
				}
				if (this.pendingViewAction) {
					const drawer = this.pendingViewAction;
					this.pendingViewAction = undefined;
					this.post({ type: 'openDrawer', drawer });
				}
				break;
			}
			case 'sendPrompt': {
				const text = String(msg.text ?? '').trim();
				const mode = (msg.mode as ChatMode) || this.getActiveSession().mode;
				const chips = Array.isArray(msg.chips) ? (msg.chips as ContextChip[]) : [];
				const images = Array.isArray(msg.images) ? (msg.images as ImageAttachment[]) : [];
				if (text || images.length > 0) {
					await this.handleUserSubmission(text, mode, chips, images);
				}
				break;
			}
			case 'stop': {
				this.stopGeneration();
				break;
			}
			case 'setMode': {
				const session = this.getActiveSession();
				session.mode = (msg.mode as ChatMode) || 'agent';
				await this.saveSessions();
				await this.pushState();
				break;
			}
			case 'newChat': {
				await this.startNewChat();
				break;
			}
			case 'selectSession': {
				const id = String(msg.sessionId ?? '');
				if (this.sessions.some(s => s.id === id)) {
					this.stopGeneration();
					this.activeSessionId = id;
					await this.pushState();
				}
				break;
			}
			case 'deleteSession': {
				const id = String(msg.sessionId ?? '');
				this.sessions = this.sessions.filter(s => s.id !== id);
				if (this.sessions.length === 0) {
					this.sessions.push(createEmptySession('agent'));
				}
				if (this.activeSessionId === id) {
					this.activeSessionId = this.sessions[0].id;
				}
				await this.saveSessions();
				await this.pushState();
				break;
			}
			case 'updateSettings': {
				const payload = (msg.settings ?? {}) as Partial<CaudateSettings> & { apiKey?: string };
				await this.llm.updateSettings(payload);
				await this.pushState();
				break;
			}
			case 'testProvider': {
				const provider = (msg.provider as ProviderId) || (await this.llm.getSettings()).provider;
				await this.refreshModels(provider, false);
				break;
			}
			case 'queryMentions': {
				const query = String(msg.query ?? '').toLowerCase();
				const [files, folders] = await Promise.all([
					this.workspaceIndex.listWorkspaceFiles(250),
					this.workspaceIndex.listWorkspaceFolders(60),
				]);
				const filteredFiles = files
					.filter(f => !query || f.toLowerCase().includes(query))
					.slice(0, 10)
					.map(f => ({ kind: 'file', label: path.basename(f), detail: f, filePath: f }));
				const filteredFolders = folders
					.filter(f => !query || f.toLowerCase().includes(query))
					.slice(0, 5)
					.map(f => ({ kind: 'folder', label: path.basename(f), detail: f, filePath: f }));
				const notepadItems = this.rulesService.getNotepads()
					.filter(n => !query || n.title.toLowerCase().includes(query))
					.slice(0, 5)
					.map(n => ({ kind: 'notepad', label: `notepad:${n.title}`, detail: n.content.slice(0, 60), notepadId: n.id }));

				const specials = [
					{ kind: 'codebase', label: 'codebase', detail: 'Semantic vector + lexical workspace search' },
					{ kind: 'problems', label: 'problems', detail: 'Active VS Code diagnostics & compiler errors' },
					{ kind: 'git', label: 'git', detail: 'Current branch, git status, commits & diff' },
					{ kind: 'terminal', label: 'terminal', detail: 'Recent terminal & command outputs' },
					{ kind: 'symbols', label: 'symbols', detail: 'Search LSP workspace classes & functions' },
					{ kind: 'web', label: 'web', detail: 'Live web search for latest docs & answers' },
					{ kind: 'docs', label: 'docs', detail: 'Fetch & attach a documentation URL' },
				].filter(s => !query || s.label.includes(query));

				this.post({
					type: 'mentionResults',
					items: [...specials, ...notepadItems, ...filteredFiles, ...filteredFolders],
				});
				break;
			}
			case 'querySlashCommands': {
				const query = String(msg.query ?? '').toLowerCase();
				const all = await this.rulesService.listSlashCommands(this.workspaceIndex.getWorkspaceRoot());
				const filtered = all.filter(c => !query || c.name.toLowerCase().includes(query));
				this.post({ type: 'slashResults', items: filtered });
				break;
			}
			case 'promptDocUrl': {
				const url = await vscode.window.showInputBox({
					title: 'Attach Documentation URL (@docs)',
					prompt: 'Enter a documentation page URL to fetch and cache',
					placeHolder: 'https://docs.example.com/api',
				});
				if (url && url.trim()) {
					this.post({
						type: 'attachChip',
						chip: {
							id: `docs_${Date.now()}`,
							kind: 'docs',
							label: `docs:${url.replace(/^https?:\/\//, '').slice(0, 28)}`,
							detail: url.trim(),
							url: url.trim(),
						},
					});
				}
				break;
			}
			case 'openDiff': {
				await this.toolExecutor.openEditDiff(String(msg.editId ?? ''));
				break;
			}
			case 'revertEdit': {
				const editId = String(msg.editId ?? '');
				const ok = await this.toolExecutor.revertEdit(editId);
				if (ok) {
					this.markEditReverted(editId);
					await this.saveSessions();
					await this.pushState();
					vscode.window.showInformationMessage('Reverted file edit.');
				}
				break;
			}
			case 'restoreCheckpoint': {
				const checkpointId = String(msg.checkpointId ?? '');
				const revertedCount = await this.toolExecutor.restoreCheckpoint(checkpointId);
				if (revertedCount > 0) {
					this.markCheckpointReverted(checkpointId);
					await this.saveSessions();
					await this.pushState();
					vscode.window.showInformationMessage(`Restored checkpoint (${revertedCount} file edit${revertedCount === 1 ? '' : 's'} reverted).`);
				}
				break;
			}
			case 'reviewKeepAll': {
				const session = this.getActiveSession();
				for (const t of session.turns) {
					for (const c of t.toolCards ?? []) {
						if (c.editRecord && !c.editRecord.reverted) {
							c.editRecord.accepted = true;
						}
					}
				}
				await this.saveSessions();
				await this.pushState();
				break;
			}
			case 'reviewUndoAll': {
				const session = this.getActiveSession();
				const allPending: FileEditRecord[] = [];
				for (const t of session.turns) {
					for (const c of t.toolCards ?? []) {
						if (c.editRecord && !c.editRecord.reverted && !c.editRecord.accepted) {
							allPending.push(c.editRecord);
						}
					}
				}
				let reverted = 0;
				for (let i = allPending.length - 1; i >= 0; i--) {
					const rec = allPending[i];
					if (await this.toolExecutor.revertEdit(rec.id)) {
						this.markEditReverted(rec.id);
						reverted++;
					}
				}
				await this.saveSessions();
				await this.pushState();
				if (reverted > 0) {
					vscode.window.showInformationMessage(`Reverted ${reverted} file edit${reverted === 1 ? '' : 's'}.`);
				} else if (allPending.length > 0) {
					vscode.window.showWarningMessage('Could not revert edits from an earlier window session (diff snapshots are cleared on reload).');
				}
				break;
			}
			case 'reviewNextFile': {
				const pending = this.collectPendingEdits(this.getActiveSession());
				if (pending.length > 0) {
					const target = pending[this.reviewIndex % pending.length];
					this.reviewIndex++;
					await this.toolExecutor.openEditDiff(target.id);
				}
				break;
			}
			case 'approvalDecision': {
				const toolCallId = String(msg.toolCallId ?? '');
				const approved = Boolean(msg.approved);
				const waiter = this.pendingApprovals.get(toolCallId);
				if (waiter) {
					this.pendingApprovals.delete(toolCallId);
					waiter.resolve(approved);
				}
				break;
			}
			case 'moveToTerminal': {
				const cmd = String(msg.command ?? '');
				if (cmd) {
					this.toolExecutor.moveCommandToTerminal(cmd);
				}
				break;
			}
			case 'applyCodeBlock': {
				await this.applyCodeToActiveEditor(String(msg.code ?? ''));
				break;
			}
			case 'saveCodeToFile': {
				const code = String(msg.code ?? '');
				let relPath = String(msg.filePath ?? '').trim();
				if (!relPath) {
					const picked = await vscode.window.showInputBox({
						title: 'Save Code Block to Project Explorer',
						prompt: 'Enter a relative file path inside your project (e.g. index.html, src/app.py)',
						placeHolder: 'src/app.py',
					});
					if (!picked || !picked.trim()) {
						break;
					}
					relPath = picked.trim();
				}
				const cpId = `cp_save_${Date.now()}`;
				this.toolExecutor.registerCheckpoint(cpId);
				const res = await this.toolExecutor.execute('write_file', { path: relPath, content: code }, cpId);
				this.workspaceIndex.flushPendingWorkspaceMount();
				await this.pushState();
				if (res.isError) {
					vscode.window.showErrorMessage(res.output);
				} else {
					vscode.window.showInformationMessage(`Saved ${relPath} to Project Explorer.`);
				}
				break;
			}
			case 'approveArtifactPlan': {
				const artifactId = String(msg.artifactId ?? '');
				const session = this.getActiveSession();
				const turn = session.turns.find(t => t.artifact?.id === artifactId);
				if (turn?.artifact) {
					turn.artifact.approved = true;
					await this.saveSessions();
					await this.runConversationTurn(
						`Execute the approved implementation plan step-by-step now:\n\n${turn.artifact.markdown}`,
						'agent',
						[],
						[]
					);
				}
				break;
			}
			case 'openArtifactMarkdown': {
				const md = String(msg.markdown ?? '');
				const doc = await vscode.workspace.openTextDocument({ content: md, language: 'markdown' });
				await vscode.window.showTextDocument(doc);
				break;
			}
			case 'compactChat': {
				await this.compactActiveSession();
				break;
			}
			case 'rebuildIndex': {
				await this.vectorIndex.rebuildIndex();
				await this.pushState();
				break;
			}
			case 'reloadMcp': {
				await this.mcpClient.reload(this.workspaceIndex.getWorkspaceRoot());
				await this.pushState();
				break;
			}
			case 'editMcpConfig': {
				await this.mcpClient.openOrCreateConfig(this.workspaceIndex.getWorkspaceRoot());
				break;
			}
			case 'saveNotepad': {
				await this.rulesService.saveNotepad({
					id: typeof msg.id === 'string' && msg.id ? msg.id : undefined,
					title: String(msg.title ?? 'Untitled Note'),
					content: String(msg.content ?? ''),
				});
				await this.pushState();
				break;
			}
			case 'deleteNotepad': {
				await this.rulesService.deleteNotepad(String(msg.id ?? ''));
				await this.pushState();
				break;
			}
			case 'spawnWorktree': {
				const taskPrompt = String(msg.prompt ?? '').trim();
				if (taskPrompt) {
					try {
						await this.worktreeManager.spawnTask(taskPrompt);
						await this.pushState();
					} catch (err) {
						vscode.window.showErrorMessage(`Could not start parallel worktree agent: ${err instanceof Error ? err.message : String(err)}`);
					}
				}
				break;
			}
			case 'openWorktree': {
				await this.worktreeManager.openWorktree(String(msg.taskId ?? ''));
				break;
			}
			case 'mergeWorktree': {
				try {
					await this.worktreeManager.mergeTask(String(msg.taskId ?? ''));
					await this.pushState();
				} catch (err) {
					vscode.window.showErrorMessage(`Merge failed: ${err instanceof Error ? err.message : String(err)}`);
				}
				break;
			}
			case 'discardWorktree': {
				await this.worktreeManager.discardTask(String(msg.taskId ?? ''));
				await this.pushState();
				break;
			}
			case 'installStarterPack': {
				const packId = String(msg.packId ?? '');
				let targetRoot = this.workspaceIndex.getWorkspaceRoot();
				if (!targetRoot) {
					const picked = await vscode.window.showOpenDialog({
						canSelectFiles: false,
						canSelectFolders: true,
						canSelectMany: false,
						title: 'Select Project Folder for Starter Pack',
						openLabel: 'Install Pack Here',
					});
					if (!picked || picked.length === 0) {
						const cancelMsg = 'Pack install cancelled (no folder selected).';
						this.post({ type: 'packResult', packId, ok: false, message: cancelMsg });
						break;
					}
					targetRoot = picked[0].fsPath;
				}
				const res = await this.starterPacks.installStarterPack(packId, targetRoot);
				this.post({ type: 'packResult', packId, ok: res.ok, message: res.message });
				if (res.ok) {
					const action = await vscode.window.showInformationMessage(res.message, 'Open Folder');
					if (action === 'Open Folder' && !this.workspaceIndex.getWorkspaceRoot()) {
						await vscode.commands.executeCommand('vscode.openFolder', vscode.Uri.file(targetRoot), { forceNewWindow: false });
					}
				} else {
					vscode.window.showWarningMessage(res.message);
				}
				break;
			}
			case 'exportSyncBundle': {
				const settings = await this.llm.getSettings();
				const safeSettings = { ...settings, hasApiKey: undefined };
				const res = await this.starterPacks.exportEncryptedBundle({
					settings: safeSettings,
					notepads: this.rulesService.getNotepads(),
				});
				this.post({ type: 'syncNotice', ok: res.ok, message: res.message });
				break;
			}
			case 'importSyncBundle': {
				const res = await this.starterPacks.importEncryptedBundle();
				if (res.ok && res.data) {
					const bundle = res.data as { settings?: Partial<CaudateSettings>; notepads?: Array<{ id?: string; title: string; content: string }> };
					if (bundle.settings && typeof bundle.settings === 'object') {
						await this.llm.updateSettings(bundle.settings);
					}
					if (Array.isArray(bundle.notepads)) {
						for (const np of bundle.notepads) {
							if (np && typeof np.title === 'string' && typeof np.content === 'string') {
								await this.rulesService.saveNotepad({ title: np.title, content: np.content });
							}
						}
					}
					await this.pushState();
				}
				this.post({ type: 'syncNotice', ok: res.ok, message: res.message });
				break;
			}
			case 'checkUpdates': {
				const upd = await this.starterPacks.checkForUpdates();
				const msgText = upd.error
					? upd.error
					: upd.updateAvailable
						? `Update available: Caudate IDE v${upd.latestVersion} (current: v${upd.currentVersion}).`
						: `You are up to date (Caudate IDE v${upd.currentVersion}).`;
				this.post({ type: 'updateResult', ...upd, message: msgText });
				break;
			}
			case 'openExternalUrl': {
				const rawUrl = String(msg.url ?? '').trim();
				try {
					const parsed = new URL(rawUrl);
					if (parsed.protocol === 'https:') {
						await vscode.env.openExternal(vscode.Uri.parse(parsed.toString()));
					}
				} catch {
					// Ignore invalid URL
				}
				break;
			}
			case 'openWorkspaceFolder': {
				const picked = await vscode.window.showOpenDialog({
					canSelectFiles: false,
					canSelectFolders: true,
					canSelectMany: false,
					title: 'Open Project Folder in Caudate IDE',
					openLabel: 'Open Folder',
				});
				if (picked && picked.length > 0) {
					this.workspaceIndex.mountFolderInPlace(picked[0].fsPath);
					await this.pushState();
				}
				break;
			}
			case 'createProjectFolder': {
				const name = await vscode.window.showInputBox({
					title: 'Caudate IDE · Create New Project Folder',
					prompt: 'Enter a folder name (created under ~/CaudateProjects/ and opened in Explorer immediately)',
					placeHolder: 'my-website',
					value: 'my-project',
				});
				if (name && name.trim()) {
					await this.workspaceIndex.ensureWorkspaceFolder(name.trim());
					await this.pushState();
				}
				break;
			}
		}
	}

	private async handleUserSubmission(text: string, mode: ChatMode, chips: ContextChip[], images: ImageAttachment[]): Promise<void> {
		// Handle built-in & custom slash commands
		const slashMatch = /^\/([a-zA-Z0-9_-]+)(?:\s+([\s\S]*))?$/.exec(text);
		if (slashMatch) {
			const cmd = slashMatch[1].toLowerCase();
			const rest = (slashMatch[2] ?? '').trim();
			if (cmd === 'compact') {
				await this.compactActiveSession();
				return;
			}
			if (cmd === 'index') {
				const status = await this.vectorIndex.rebuildIndex();
				vscode.window.showInformationMessage(`Caudate Index rebuilt: ${status.indexedFiles} files, ${status.indexedChunks} chunks.`);
				return;
			}
			if (cmd === 'review') {
				await this.reviewGitDiff();
				return;
			}
			if (cmd === 'fix') {
				await this.fixActiveFileProblems();
				return;
			}
			if (cmd === 'plan') {
				await this.runConversationTurn(rest || 'Create an implementation plan for the current task.', 'plan', chips, images);
				return;
			}
			if (cmd === 'test') {
				await this.runConversationTurn(
					rest || 'Generate comprehensive unit tests for the active file and run them to verify everything passes.',
					'agent',
					chips,
					images
				);
				return;
			}
			if (cmd === 'worktree') {
				if (!rest) {
					await this.openPanelDrawer('agents');
					return;
				}
				try {
					await this.worktreeManager.spawnTask(rest);
					await this.openPanelDrawer('agents');
				} catch (err) {
					vscode.window.showErrorMessage(`Could not start worktree agent: ${err instanceof Error ? err.message : String(err)}`);
				}
				return;
			}

			// Custom .caudate/commands/<name>.md
			const allCmds = await this.rulesService.listSlashCommands(this.workspaceIndex.getWorkspaceRoot());
			const custom = allCmds.find(c => !c.builtin && c.name.toLowerCase() === cmd);
			if (custom?.template) {
				const expanded = rest ? `${custom.template}\n\nAdditional Input:\n${rest}` : custom.template;
				await this.runConversationTurn(expanded, mode, chips, images);
				return;
			}
		}

		await this.runConversationTurn(text, mode, chips, images);
	}

	private async compactActiveSession(): Promise<void> {
		const session = this.getActiveSession();
		if (session.turns.length < 2) {
			vscode.window.showInformationMessage('Conversation is already compact.');
			return;
		}
		const transcript = session.turns
			.map(t => `${t.role.toUpperCase()}: ${t.content.slice(0, 1200)}`)
			.join('\n\n')
			.slice(0, 18_000);

		try {
			const res = await this.llm.streamChat({
				temperature: 0.1,
				maxTokens: 700,
				messages: [
					{
						role: 'system',
						content: 'Summarize this coding conversation into a dense technical handoff (goals, files edited, decisions, open items). Keep it concise.',
					},
					{ role: 'user', content: transcript },
				],
			});
			session.compactedSummary = res.text.trim();
			session.turns = session.turns.slice(-2);
			await this.saveSessions();
			await this.pushState();
			vscode.window.showInformationMessage('Compacted conversation history to free up context tokens.');
		} catch (err) {
			vscode.window.showErrorMessage(`Compact failed: ${err instanceof Error ? err.message : String(err)}`);
		}
	}

	private async refreshModels(provider: ProviderId, silent: boolean): Promise<void> {
		const result = await this.llm.testConnection(provider);
		if (result.ok) {
			this.discoveredModels[provider] = result.models;
			const settings = await this.llm.getSettings();
			const hasModel = (id: string) => result.models.some(m => m.id === id);
			if (provider === 'lmstudio' && result.models.length > 0 && (!settings.lmstudioModel || !hasModel(settings.lmstudioModel))) {
				await this.llm.updateSettings({ lmstudioModel: result.models[0].id });
			} else if (provider === 'ollama' && result.models.length > 0 && (!settings.ollamaModel || !hasModel(settings.ollamaModel))) {
				const preferred = result.models.find(m => !/:cloud$/i.test(m.id)) ?? result.models[0];
				await this.llm.updateSettings({ ollamaModel: preferred.id });
			}
		}
		this.post({
			type: 'providerTestResult',
			provider,
			ok: result.ok,
			message: result.message,
			models: result.models,
			silent,
		});
		await this.pushState();
	}

	private async runConversationTurn(
		userText: string,
		mode: ChatMode,
		chips: ContextChip[],
		images: ImageAttachment[]
	): Promise<void> {
		if (this.activeAbort) {
			this.stopGeneration();
		}

		const session = this.getActiveSession();
		session.mode = mode;
		session.updatedAt = Date.now();
		if (session.turns.length === 0) {
			session.title = (userText || 'Image prompt').slice(0, 48) + (userText.length > 48 ? '...' : '');
		}

		const checkpointId = `cp_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
		this.toolExecutor.registerCheckpoint(checkpointId);

		const userTurn: UITurn = {
			id: `u_${Date.now()}`,
			role: 'user',
			content: userText,
			timestamp: Date.now(),
			mode,
			contextChips: chips,
			images: images.length > 0 ? images : undefined,
			checkpointId,
		};
		session.turns.push(userTurn);

		const settings = await this.llm.getSettings();
		const activeModel = this.llm.getActiveModelName(settings);

		const assistantTurn: UITurn = {
			id: `a_${Date.now() + 1}`,
			role: 'assistant',
			content: '',
			thinking: '',
			timestamp: Date.now(),
			mode,
			model: activeModel,
			toolCards: [],
		};
		session.turns.push(assistantTurn);
		await this.saveSessions();

		const abort = new AbortController();
		this.activeAbort = abort;
		await this.pushState();

		try {
			const referencedFiles = chips.map(c => c.filePath).filter((f): f is string => Boolean(f));
			const activeEditor = vscode.window.activeTextEditor;
			const root = this.workspaceIndex.getWorkspaceRoot();
			if (activeEditor) {
				referencedFiles.push(
					root ? path.relative(root, activeEditor.document.fileName).replace(/\\/g, '/') : path.basename(activeEditor.document.fileName)
				);
			}

			const systemPrompt = await this.buildSystemPrompt(mode, settings, referencedFiles, session.compactedSummary);
			const contextBlock = await this.buildContextBlock(userText, chips);

			const apiMessages: ChatMessageParam[] = [
				{ role: 'system', content: systemPrompt },
			];

			const priorTurns = session.turns.slice(0, -2).slice(-14);
			for (const t of priorTurns) {
				let contentText = t.content || '';
				if (t.role === 'assistant' && t.toolCards && t.toolCards.length > 0) {
					const summaryLines = t.toolCards.map(c => `[${c.status}] ${c.summary}${c.output ? ` -> ${c.output.slice(0, 180)}` : ''}`);
					contentText = `${contentText}\n\nTool execution summary:\n${summaryLines.join('\n')}`.trim();
				}
				apiMessages.push({
					role: t.role,
					content: contentText || '(no output)',
				});
			}

			const fullUserText = contextBlock
				? `${contextBlock}\n\n---\nUser Request:\n${userText}`
				: userText;

			if (images.length > 0) {
				const parts: MessageContentPart[] = [
					{ type: 'text', text: fullUserText || 'Inspect the attached image(s).' },
					...images.map(img => ({
						type: 'image_url' as const,
						image_url: { url: img.dataUrl },
					})),
				];
				apiMessages.push({ role: 'user', content: parts });
			} else {
				apiMessages.push({ role: 'user', content: fullUserText });
			}

			const maxSteps = mode === 'agent' ? settings.agentMaxSteps : 1;
			const wantsBrowser = /\b(browser|web|url|http|localhost|click|screenshot|page|website|ui|preview|render|dom)\b/i.test(userText);
			const tools = mode === 'agent' ? this.toolExecutor.getAllToolSchemas(wantsBrowser) : undefined;

			for (let step = 0; step < maxSteps; step++) {
				if (abort.signal.aborted) {
					break;
				}

				const result = await this.llm.streamChat({
					messages: apiMessages,
					tools,
					signal: abort.signal,
					onDelta: delta => {
						if (delta.text) {
							assistantTurn.content += delta.text;
						}
						if (delta.thinking) {
							assistantTurn.thinking = (assistantTurn.thinking ?? '') + delta.thinking;
						}
						this.post({ type: 'turnUpdate', turn: assistantTurn });
					},
				});

				assistantTurn.model = result.model;

				// If inline <tool_call> tags were stripped from result.text, keep displayed assistant text clean
				if (step === 0 && result.toolCalls.length > 0 && /<tool_call>/i.test(assistantTurn.content)) {
					assistantTurn.content = result.text;
					this.post({ type: 'turnUpdate', turn: assistantTurn });
				}

				let effectiveToolCalls = tools ? result.toolCalls : [];
				let synthesizedFromMarkdown = false;

				// Universal fallback ONLY on step 0 (when the model never used native tools in this turn —
				// e.g. gemma3:27b or models that emit labeled markdown code blocks instead of write_file).
				// Never run on step > 0 summaries so post-edit summaries cannot overwrite files!
				if (tools && step === 0 && effectiveToolCalls.length === 0 && result.text.trim()) {
					const extractedFiles = extractFileBlocksFromMarkdown(result.text, userText);
					if (extractedFiles.length > 0) {
						synthesizedFromMarkdown = true;
						effectiveToolCalls = extractedFiles.map((f, idx) => ({
							id: `md_write_${Date.now()}_${idx}`,
							name: 'write_file',
							arguments: JSON.stringify({ path: f.path, content: f.content }),
						}));
					}
				}

				if (!tools || effectiveToolCalls.length === 0) {
					if (step === 0 && !assistantTurn.content.trim() && !assistantTurn.thinking?.trim() && (!assistantTurn.toolCards || assistantTurn.toolCards.length === 0)) {
						assistantTurn.error = `Model "${result.model}" returned an empty response. Try sending again or switch to another model in the dropdown below.`;
						this.post({ type: 'turnUpdate', turn: assistantTurn });
					}
					break;
				}

				apiMessages.push({
					role: 'assistant',
					content: result.text || null,
					tool_calls: effectiveToolCalls.map(tc => ({
						id: tc.id,
						type: 'function',
						function: { name: tc.name, arguments: tc.arguments },
					})),
				});

				if (assistantTurn.content && !assistantTurn.content.endsWith('\n')) {
					assistantTurn.content += '\n\n';
				}

				for (const tc of effectiveToolCalls) {
					if (abort.signal.aborted) {
						break;
					}
					let parsedArgs: Record<string, unknown> = {};
					let parseErr: string | undefined;
					try {
						const rawParsed: unknown = tc.arguments ? JSON.parse(tc.arguments) : {};
						if (rawParsed === null || typeof rawParsed !== 'object' || Array.isArray(rawParsed)) {
							parseErr = 'Tool arguments must be a JSON object.';
						} else {
							parsedArgs = rawParsed as Record<string, unknown>;
						}
					} catch (e) {
						parseErr = e instanceof Error ? e.message : String(e);
					}

					const desc = this.toolExecutor.describeToolCall(tc.name, parsedArgs);
					const card: ToolExecutionCard = {
						id: tc.id,
						toolName: tc.name,
						summary: desc.summary,
						argsPreview: desc.argsPreview,
						command: desc.command,
						status: 'pending',
					};
					assistantTurn.toolCards = assistantTurn.toolCards ?? [];
					assistantTurn.toolCards.push(card);
					this.post({ type: 'turnUpdate', turn: assistantTurn });

					if (parseErr) {
						card.status = 'error';
						card.output = `Invalid JSON arguments for ${tc.name}: ${parseErr}. Please emit valid JSON arguments.`;
						this.post({ type: 'turnUpdate', turn: assistantTurn });
						apiMessages.push({
							role: 'tool',
							tool_call_id: tc.id,
							name: tc.name,
							content: card.output,
						});
						continue;
					}

					// Evaluate command allowlist/denylist or write permissions
					let needsApproval = false;
					if (tc.name === 'run_terminal_command') {
						const evalRes = this.ignoreService.evaluateCommand(String(parsedArgs.command ?? ''), settings);
						if (evalRes.decision === 'deny') {
							card.status = 'denied';
							card.output = `Blocked by command policy: ${evalRes.reason}`;
							this.post({ type: 'turnUpdate', turn: assistantTurn });
							apiMessages.push({
								role: 'tool',
								tool_call_id: tc.id,
								name: tc.name,
								content: card.output,
							});
							continue;
						}
						needsApproval = evalRes.decision === 'ask';
					} else if ((tc.name === 'write_file' || tc.name === 'edit_file' || tc.name === 'delete_file' || tc.name === 'rename_file') && !settings.autoApproveWrites) {
						needsApproval = true;
					}

					if (needsApproval) {
						this.activePendingApproval = { id: tc.id, summary: desc.summary };
						this.post({ type: 'pendingApproval', approval: this.activePendingApproval });
						const approved = await this.waitForApproval(tc.id, abort.signal);
						this.activePendingApproval = undefined;
						this.post({ type: 'pendingApproval', approval: null });
						if (!approved) {
							card.status = 'denied';
							card.output = 'User denied this action.';
							this.post({ type: 'turnUpdate', turn: assistantTurn });
							apiMessages.push({
								role: 'tool',
								tool_call_id: tc.id,
								name: tc.name,
								content: 'Action was denied by the user. Do not retry the exact same denied action; ask or adapt.',
							});
							continue;
						}
					}

					card.status = 'running';
					this.post({ type: 'turnUpdate', turn: assistantTurn });

					const toolResult = await this.toolExecutor.execute(
						tc.name,
						parsedArgs,
						checkpointId,
						abort.signal,
						liveOut => {
							card.output = liveOut;
							this.post({ type: 'turnUpdate', turn: assistantTurn });
						}
					);

					card.status = toolResult.isError ? 'error' : 'done';
					card.output = toolResult.output.slice(0, 4000);
					card.editRecord = toolResult.editRecord;
					card.screenshotDataUrl = toolResult.screenshotDataUrl;
					this.post({ type: 'turnUpdate', turn: assistantTurn });

					apiMessages.push({
						role: 'tool',
						tool_call_id: tc.id,
						name: tc.name,
						content: toolResult.output.slice(0, 14_000),
					});
				}

				// If files were materialized from a non-tool markdown response, finish cleanly without re-prompting
				if (synthesizedFromMarkdown) {
					break;
				}
			}

			// In Plan mode, attach an Antigravity-style interactive Implementation Plan Artifact Card
			if (mode === 'plan' && assistantTurn.content.trim()) {
				const artifact: ArtifactCard = {
					id: `art_${Date.now()}`,
					kind: 'plan',
					title: 'Implementation Plan',
					markdown: assistantTurn.content.trim(),
					approved: false,
				};
				assistantTurn.artifact = artifact;
			}
		} catch (err) {
			if (!abort.signal.aborted) {
				assistantTurn.error = err instanceof Error ? err.message : String(err);
			}
		} finally {
			if (this.activeAbort === abort) {
				this.activeAbort = undefined;
			}
			session.updatedAt = Date.now();
			await this.saveSessions();
			await this.pushState();
			// Mount any newly auto-created project folder into Explorer AFTER all writes & session saves complete
			this.workspaceIndex.flushPendingWorkspaceMount();
		}
	}

	private waitForApproval(toolCallId: string, signal: AbortSignal): Promise<boolean> {
		return new Promise<boolean>(resolve => {
			if (signal.aborted) {
				resolve(false);
				return;
			}
			const onAbort = () => {
				this.pendingApprovals.delete(toolCallId);
				resolve(false);
			};
			signal.addEventListener('abort', onAbort, { once: true });
			this.pendingApprovals.set(toolCallId, {
				resolve: (approved: boolean) => {
					signal.removeEventListener('abort', onAbort);
					resolve(approved);
				},
			});
		});
	}

	private async buildSystemPrompt(
		mode: ChatMode,
		settings: CaudateSettings,
		activeFiles: string[],
		compactedSummary?: string
	): Promise<string> {
		const root = this.workspaceIndex.getWorkspaceRoot();
		const rules = await this.rulesService.loadScopedRules(root, activeFiles);

		const modeGuidance = mode === 'agent'
			? [
				'You are Caudate AI Agent inside Caudate IDE (an autonomous VS Code IDE like Cursor & Antigravity).',
				'Follow this autonomous engineering workflow on every coding or build task:',
				'1. INSPECT FIRST: Use list_dir, read_file, codebase_search, or search_files to understand existing files before editing. If the user provides an http(s) URL, call fetch_url to read it instead of guessing.',
				'2. CREATE & EDIT REAL FILES: Always use write_file, edit_file, rename_file, and delete_file with clean relative paths (e.g. "index.html", "src/app.ts", "requirements.txt"). Write complete, production-ready code — never leave "// TODO" stubs and never announce file writes without executing them in the same turn.',
				'3. INSTALL DEPENDENCIES: When creating or updating an app that needs packages (npm/pnpm/yarn/pip/cargo), run the install command via run_terminal_command (e.g. "npm install" or "pip install -r requirements.txt").',
				'4. VERIFY & SELF-HEAL: After editing code, call get_diagnostics and run build/test/typecheck commands via run_terminal_command. If any error appears, fix it automatically and re-verify before finishing.',
				'5. RUN & PREVIEW APPS: To launch a web server or app (e.g. "npm run dev", "python -m http.server 3000"), call run_terminal_command with background=true so it stays running in the Integrated Terminal, and optionally verify live UI with browser_navigate / browser_screenshot.',
				'6. NON-TOOL MODEL FALLBACK: If native tool calling is unavailable on your model, ALWAYS label every code block with ```<lang>:<relative/path> (e.g. ```html:index.html) and Caudate IDE will automatically create/update those files inside the Project Explorer.',
				'7. CONCISE SUMMARY: Finish with a brief summary of files created/updated, commands run, and how to open or run the app.',
			].join('\n')
			: mode === 'plan'
				? 'You are Caudate AI in Plan Mode. Produce a clear, structured Implementation Plan in Markdown with sections: ## Goal, ## Proposed Changes (grouped by file path), ## Task Checklist (- [ ] items), and ## Verification Plan. Be concrete and actionable.'
				: 'You are Caudate AI in Ask Mode (read-only Q&A). Answer questions concisely and accurately using the provided codebase context. IMPORTANT: You do NOT have file-write tools in Ask Mode — never claim you created or modified files on disk. If the user asks you to build or create files, provide the code blocks clearly (labeled with ```lang:filename) and remind them they can click "Save" on any code block or switch to Agent mode (top-left tab) to create/edit files automatically in the Project Explorer.';

		const parts = [
			modeGuidance,
			`Operating system: ${process.platform}.`,
			root ? `Workspace root: ${root}` : 'No workspace folder is currently open (writing a file will automatically create and mount a new project folder in Explorer).',
		];
		if (root && mode === 'agent') {
			try {
				const topEntries = await fs.promises.readdir(root, { withFileTypes: true });
				const visible = topEntries
					.filter(e => !e.name.startsWith('.git') && e.name !== 'node_modules' && e.name !== '.venv')
					.slice(0, 30)
					.map(e => (e.isDirectory() ? `${e.name}/` : e.name));
				if (visible.length > 0) {
					parts.push(`### Workspace Top-Level Files\n${visible.join(', ')}`);
				} else {
					parts.push('### Workspace Top-Level Files\n(empty folder — ready for new project files)');
				}
			} catch {
				// Ignore unreadable root
			}
		}
		if (compactedSummary) {
			parts.push(`### Compacted Earlier Conversation Summary\n${compactedSummary}`);
		}
		if (rules) {
			parts.push(rules);
		}
		if (settings.systemPrompt.trim()) {
			parts.push(`### User Custom Instructions\n${settings.systemPrompt.trim()}`);
		}
		return parts.join('\n\n');
	}

	private async buildContextBlock(userText: string, chips: ContextChip[]): Promise<string> {
		const sections: string[] = [];
		const activeEditor = vscode.window.activeTextEditor;
		const root = this.workspaceIndex.getWorkspaceRoot();
		if (activeEditor) {
			const rel = root
				? path.relative(root, activeEditor.document.fileName).replace(/\\/g, '/')
				: path.basename(activeEditor.document.fileName);
			sections.push(`Active editor: ${rel} (cursor line ${activeEditor.selection.active.line + 1}, language: ${activeEditor.document.languageId})`);
		}

		for (const chip of chips) {
			if (chip.kind === 'selection' && chip.content) {
				sections.push(`### Selection (${chip.filePath ?? chip.label}:${chip.startLine ?? 1}-${chip.endLine ?? 1})\n\`\`\`\n${chip.content.slice(0, 12_000)}\n\`\`\``);
			} else if (chip.kind === 'file' && chip.filePath) {
				try {
					const { absolutePath, relativePath } = this.workspaceIndex.resolvePath(chip.filePath);
					const respect = vscode.workspace.getConfiguration('caudate').get<boolean>('privacy.respectIgnoreFiles', true);
					this.ignoreService.assertAllowedPath(relativePath, root, respect);
					const text = await fs.promises.readFile(absolutePath, 'utf8');
					sections.push(`### File: ${chip.filePath}\n\`\`\`\n${text.slice(0, 16_000)}\n\`\`\``);
				} catch (err) {
					sections.push(`### File: ${chip.filePath} (skipped: ${err instanceof Error ? err.message : String(err)})`);
				}
			} else if (chip.kind === 'folder' && chip.filePath) {
				try {
					sections.push(`### ${await this.workspaceIndex.buildFolderSummary(chip.filePath)}`);
				} catch {
					// Skip
				}
			} else if (chip.kind === 'problems') {
				sections.push(`### VS Code Diagnostics\n${chip.content ?? this.workspaceIndex.collectDiagnostics()}`);
			} else if (chip.kind === 'codebase') {
				const hits = await this.vectorIndex.search(userText, 8);
				if (hits.length > 0) {
					const modeTag = hits[0].usedEmbeddings ? 'Semantic Vector' : 'Hybrid Lexical';
					const formatted = hits.map(h => `File: ${h.relativePath}:${h.startLine}-${h.endLine}\n${h.snippet}`).join('\n\n');
					sections.push(`### @codebase Matches (${modeTag})\n${formatted}`);
				}
			} else if (chip.kind === 'git') {
				sections.push(`### @git Context\n${chip.content ?? await this.gitSuite.collectGitContext()}`);
			} else if (chip.kind === 'terminal') {
				sections.push(`### @terminal Context\n${this.workspaceIndex.collectTerminalContext()}`);
			} else if (chip.kind === 'symbols') {
				sections.push(`### @symbols Workspace Symbols\n${await this.workspaceIndex.collectWorkspaceSymbols(userText)}`);
			} else if (chip.kind === 'web') {
				sections.push(`### @web Search Results\n${await this.workspaceIndex.searchWeb(userText)}`);
			} else if (chip.kind === 'docs' && chip.url) {
				try {
					sections.push(`### @docs (${chip.url})\n${await this.workspaceIndex.fetchAndCacheDoc(chip.url)}`);
				} catch (err) {
					sections.push(`### @docs error: ${err instanceof Error ? err.message : String(err)}`);
				}
			} else if (chip.kind === 'notepad' && chip.notepadId) {
				const np = this.rulesService.getNotepads().find(n => n.id === chip.notepadId);
				if (np) {
					sections.push(`### Notepad: ${np.title}\n${np.content}`);
				}
			}
		}

		return sections.join('\n\n');
	}

	private async applyCodeToActiveEditor(code: string): Promise<void> {
		const editor = vscode.window.activeTextEditor;
		if (!editor) {
			const doc = await vscode.workspace.openTextDocument({ content: code });
			await vscode.window.showTextDocument(doc);
			return;
		}
		await editor.edit(builder => {
			if (!editor.selection.isEmpty) {
				builder.replace(editor.selection, code);
			} else {
				builder.insert(editor.selection.active, code);
			}
		});
		vscode.window.showInformationMessage('Applied code snippet to active editor.');
	}

	private markEditReverted(editId: string): void {
		for (const session of this.sessions) {
			for (const turn of session.turns) {
				for (const card of turn.toolCards ?? []) {
					if (card.editRecord?.id === editId) {
						card.editRecord.reverted = true;
					}
				}
			}
		}
	}

	private markCheckpointReverted(checkpointId: string): void {
		const session = this.getActiveSession();
		const userIdx = session.turns.findIndex(t => t.checkpointId === checkpointId);
		if (userIdx !== -1 && session.turns[userIdx + 1]) {
			for (const card of session.turns[userIdx + 1].toolCards ?? []) {
				if (card.editRecord) {
					card.editRecord.reverted = true;
				}
			}
		}
	}

	private buildHtml(webview: vscode.Webview): string {
		const nonce = crypto.randomBytes(16).toString('base64');
		const cssUri = webview.asWebviewUri(vscode.Uri.joinPath(this.context.extensionUri, 'media', 'chat.css'));
		const jsUri = webview.asWebviewUri(vscode.Uri.joinPath(this.context.extensionUri, 'media', 'chat.js'));

		return `<!DOCTYPE html>
<html lang="en">
<head>
	<meta charset="UTF-8" />
	<meta name="viewport" content="width=device-width, initial-scale=1.0" />
	<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource}; script-src 'nonce-${nonce}'; img-src ${webview.cspSource} data: blob:;" />
	<link rel="stylesheet" href="${cssUri}" />
	<title>Caudate AI</title>
</head>
<body>
	<div id="app" class="caudate-app">
		<header class="caudate-header">
			<div class="mode-tabs" role="tablist">
				<button class="mode-tab active" data-mode="agent" title="Autonomous multi-file agent with tools, browser & MCP">Agent</button>
				<button class="mode-tab" data-mode="ask" title="Read-only codebase Q&A">Ask</button>
				<button class="mode-tab" data-mode="plan" title="Generate interactive Implementation Plan artifacts">Plan</button>
			</div>
			<div class="header-actions">
				<button id="btn-packs" class="icon-btn" title="Starter Packs, Encrypted Sync &amp; Updates">📦</button>
				<button id="btn-new" class="icon-btn" title="New Chat">+</button>
				<button id="btn-agents" class="icon-btn" title="Parallel Git Worktree Agents">⎇</button>
				<button id="btn-notepads" class="icon-btn" title="Notepads">📝</button>
				<button id="btn-history" class="icon-btn" title="Chat History">◷</button>
				<button id="btn-settings" class="icon-btn" title="Providers, MCP, Index &amp; Security Settings">⚙</button>
			</div>
		</header>

		<!-- Starter Packs & Encrypted Sync Drawer (100% Free & Open Source) -->
		<div id="drawer-packs" class="drawer hidden">
			<div class="drawer-header">
				<span>📦 Starter Packs &amp; Sync</span>
				<button class="icon-btn drawer-close" data-close="drawer-packs">✕</button>
			</div>
			<div class="drawer-body settings-body">
				<div class="section-title">Curated Starter Packs (1-Click Workspace Setup)</div>
				<div class="conn-status">Installs production .caudaterules, slash commands, skills &amp; secret shields without overwriting existing files.</div>
				<div id="packs-list" class="wt-list"></div>

				<hr class="divider" />

				<div class="section-title">Encrypted Cross-Device Sync Bundle</div>
				<div class="conn-status">Export or restore your Caudate AI settings &amp; Notepads encrypted with AES-256-GCM (Windows ↔ Linux).</div>
				<div class="settings-row">
					<button id="btn-sync-export" class="btn-secondary">🔒 Export .caudate-sync</button>
					<button id="btn-sync-import" class="btn-secondary">📂 Import Bundle</button>
				</div>
				<div id="sync-notice" class="conn-status"></div>

				<hr class="divider" />

				<div class="section-title">Updates &amp; Feedback</div>
				<div class="settings-row">
					<button id="btn-check-updates" class="btn-secondary">Check for Updates</button>
					<button id="btn-report-issue" class="btn-secondary">Report Issue ↗</button>
				</div>
				<div id="update-status" class="conn-status"></div>
			</div>
		</div>

		<!-- Parallel Agents / Git Worktrees Drawer -->
		<div id="drawer-agents" class="drawer hidden">
			<div class="drawer-header">
				<span>Parallel Worktree Agents</span>
				<button class="icon-btn drawer-close" data-close="drawer-agents">✕</button>
			</div>
			<div class="drawer-body settings-body">
				<div class="field-group">
					<label for="wt-prompt">Launch Isolated Background Agent (Git Worktree)</label>
					<textarea id="wt-prompt" rows="2" placeholder="Describe a task to run in a separate branch & git worktree..."></textarea>
					<button id="btn-spawn-wt" class="btn-primary">▶ Spawn Worktree Agent</button>
				</div>
				<hr class="divider" />
				<div id="wt-list" class="wt-list"></div>
			</div>
		</div>

		<!-- Notepads Drawer -->
		<div id="drawer-notepads" class="drawer hidden">
			<div class="drawer-header">
				<span>Notepads (@notepad)</span>
				<button class="icon-btn drawer-close" data-close="drawer-notepads">✕</button>
			</div>
			<div class="drawer-body settings-body">
				<div class="field-group">
					<label for="np-title">New / Edit Notepad</label>
					<input id="np-title" type="text" placeholder="e.g. Architecture Decisions, API Spec..." />
					<textarea id="np-content" rows="4" placeholder="Reusable context notes you can attach with @notepad..."></textarea>
					<button id="btn-save-np" class="btn-primary">Save Notepad</button>
				</div>
				<hr class="divider" />
				<div id="np-list" class="wt-list"></div>
			</div>
		</div>

		<!-- History Drawer -->
		<div id="drawer-history" class="drawer hidden">
			<div class="drawer-header">
				<span>Chat History</span>
				<button class="icon-btn drawer-close" data-close="drawer-history">✕</button>
			</div>
			<div id="history-list" class="drawer-body"></div>
		</div>

		<!-- Settings Drawer -->
		<div id="drawer-settings" class="drawer hidden">
			<div class="drawer-header">
				<span>AI Providers, MCP & Index</span>
				<button class="icon-btn drawer-close" data-close="drawer-settings">✕</button>
			</div>
			<div class="drawer-body settings-body">
				<div class="field-group">
					<label>Quick Preset</label>
					<div id="preset-grid" class="preset-grid"></div>
				</div>

				<div class="field-group">
					<label for="set-provider">Active Provider</label>
					<select id="set-provider">
						<option value="ollama">Ollama (Local)</option>
						<option value="lmstudio">LM Studio (Local)</option>
						<option value="openai-compatible">OpenAI / Compatible API</option>
					</select>
				</div>

				<div id="panel-openai" class="provider-section hidden">
					<div class="field-group">
						<label for="set-openai-url">API Base URL</label>
						<input id="set-openai-url" type="text" placeholder="https://api.openai.com/v1" />
					</div>
					<div class="field-group">
						<label for="set-openai-key">API Key <span id="key-badge" class="badge">Not set</span></label>
						<input id="set-openai-key" type="password" placeholder="sk-... (stored in VS Code SecretStorage)" />
					</div>
					<div class="field-group">
						<label for="set-openai-model">Model</label>
						<input id="set-openai-model" type="text" placeholder="gpt-4o / deepseek-chat / anthropic/claude-sonnet-4" />
					</div>
				</div>

				<div id="panel-ollama" class="provider-section hidden">
					<div class="field-group">
						<label for="set-ollama-url">Ollama Server URL</label>
						<input id="set-ollama-url" type="text" placeholder="http://localhost:11434" />
					</div>
					<div class="field-group">
						<label for="set-ollama-model">Ollama Model</label>
						<input id="set-ollama-model" type="text" list="ollama-models-list" placeholder="qwen2.5-coder:7b" />
						<datalist id="ollama-models-list"></datalist>
					</div>
				</div>

				<div id="panel-lmstudio" class="provider-section hidden">
					<div class="field-group">
						<label for="set-lmstudio-url">LM Studio Server URL</label>
						<input id="set-lmstudio-url" type="text" placeholder="http://localhost:1234/v1" />
					</div>
					<div class="field-group">
						<label for="set-lmstudio-model">LM Studio Model (blank = auto-detect loaded)</label>
						<input id="set-lmstudio-model" type="text" list="lmstudio-models-list" placeholder="Auto-detect loaded model" />
						<datalist id="lmstudio-models-list"></datalist>
					</div>
				</div>

				<div class="settings-row">
					<button id="btn-test-conn" class="btn-secondary">Test & Discover Models</button>
					<span id="conn-status" class="conn-status"></span>
				</div>

				<hr class="divider" />

				<div class="section-title">Tab Autocomplete & Next Edit Prediction (NES)</div>
				<label class="checkbox-row">
					<input id="set-tab-enabled" type="checkbox" />
					<span>Enable AI Tab ghost-text autocomplete</span>
				</label>
				<label class="checkbox-row">
					<input id="set-nes-enabled" type="checkbox" />
					<span>Enable Next Edit Prediction (Cursor Tab multi-line jump)</span>
				</label>
				<div class="field-group">
					<label for="set-tab-provider">Tab Provider</label>
					<select id="set-tab-provider">
						<option value="same">Same as Chat Provider</option>
						<option value="ollama">Ollama (Local FIM)</option>
						<option value="lmstudio">LM Studio (Local)</option>
						<option value="openai-compatible">OpenAI / Compatible</option>
					</select>
				</div>
				<div class="field-group">
					<label for="set-tab-model">Tab Model Override (optional)</label>
					<input id="set-tab-model" type="text" placeholder="e.g. qwen2.5-coder:1.5b" />
				</div>

				<hr class="divider" />

				<div class="section-title">Semantic Codebase Index (@codebase)</div>
				<div class="field-group">
					<label for="set-embed-model">Embedding Model (optional — blank uses hybrid lexical)</label>
					<input id="set-embed-model" type="text" placeholder="e.g. nomic-embed-text (Ollama) or text-embedding-3-small" />
				</div>
				<div class="settings-row">
					<button id="btn-rebuild-index" class="btn-secondary">Rebuild Index</button>
					<span id="index-status" class="conn-status"></span>
				</div>

				<hr class="divider" />

				<div class="section-title">MCP Servers (.caudate/mcp.json)</div>
				<div id="mcp-list" class="mcp-list"></div>
				<div class="settings-row">
					<button id="btn-reload-mcp" class="btn-secondary">Reload MCP</button>
					<button id="btn-edit-mcp" class="btn-secondary">Edit mcp.json</button>
				</div>

				<hr class="divider" />

				<div class="section-title">Agent Security & Privacy</div>
				<label class="checkbox-row">
					<input id="set-auto-writes" type="checkbox" />
					<span>Auto-apply file edits (with Diff & Review Bar)</span>
				</label>
				<label class="checkbox-row">
					<input id="set-auto-terminal" type="checkbox" />
					<span>Auto-run non-destructive terminal commands</span>
				</label>
				<label class="checkbox-row">
					<input id="set-respect-ignore" type="checkbox" />
					<span>Protect secrets (.env, *.key) & .caudateignore</span>
				</label>
				<div class="field-group">
					<label for="set-allowlist">Command Allowlist (comma-separated prefixes)</label>
					<input id="set-allowlist" type="text" placeholder="git status, git diff, npm test, pytest" />
				</div>
				<div class="field-group">
					<label for="set-denylist">Command Denylist (comma-separated patterns)</label>
					<input id="set-denylist" type="text" placeholder="e.g. curl, deploy, dropdb" />
				</div>
				<div class="field-group">
					<label for="set-sys-prompt">Custom System Rules</label>
					<textarea id="set-sys-prompt" rows="2" placeholder=".caudate/rules/*.md, .caudaterules & .cursorrules also loaded automatically"></textarea>
				</div>

				<button id="btn-save-settings" class="btn-primary full-width">Save Settings</button>
			</div>
		</div>

		<!-- No Workspace Folder Banner -->
		<div id="workspace-banner" class="workspace-banner hidden">
			<span>📁 No project folder open</span>
			<div class="review-actions">
				<button id="btn-open-folder" class="mini-btn approve">Open Folder</button>
				<button id="btn-new-folder" class="mini-btn">New Project</button>
			</div>
		</div>

		<!-- Ask Mode Read-Only Banner -->
		<div id="ask-mode-banner" class="workspace-banner hidden">
			<span>💬 Ask mode is read-only — switch to Agent to create &amp; edit files</span>
			<div class="review-actions">
				<button id="btn-switch-agent" class="mini-btn approve">Switch to Agent</button>
			</div>
		</div>

		<main id="messages" class="messages-container"></main>

		<!-- Sticky Pending Tool Approval Bar -->
		<div id="approval-bar" class="approval-bar hidden">
			<span id="approval-summary" class="approval-summary"></span>
			<div class="review-actions">
				<button id="btn-approval-approve" class="mini-btn approve">✓ Approve</button>
				<button id="btn-approval-deny" class="mini-btn deny">✕ Deny</button>
			</div>
		</div>

		<!-- Multi-File Review Bar -->
		<div id="review-bar" class="review-bar hidden">
			<span id="review-summary"></span>
			<div class="review-actions">
				<button id="btn-review-next" class="mini-btn">Review Next</button>
				<button id="btn-review-keep" class="mini-btn approve">Keep All</button>
				<button id="btn-review-undo" class="mini-btn deny">Undo All</button>
			</div>
		</div>

		<footer class="composer">
			<div id="mention-popup" class="mention-popup hidden"></div>
			<div id="images-row" class="images-row"></div>
			<div id="chips-row" class="chips-row"></div>
			<textarea id="prompt-input" rows="2" placeholder="Ask Caudate Agent... Type @ for context, / for commands, Ctrl+V to paste screenshots"></textarea>
			<div class="token-bar">
				<div class="token-meter">
					<div id="token-fill" class="token-fill"></div>
				</div>
				<span id="token-label" class="token-label">0 / 64k</span>
				<button id="btn-compact" class="link-btn" title="Summarize history (/compact)">Compact</button>
			</div>
			<div class="composer-bar">
				<div class="composer-left">
					<button id="btn-add-context" class="pill-btn" title="Attach context (@file, @git, @web, @codebase...)">@</button>
					<button id="btn-slash" class="pill-btn" title="Slash commands (/fix, /test, /review, /plan, /worktree)">/</button>
					<button id="btn-attach-img" class="pill-btn" title="Attach image / screenshot for vision models">🖼</button>
					<input id="img-file-input" type="file" accept="image/*" multiple class="hidden" />
					<select id="model-picker" class="model-picker" title="Switch active model"></select>
				</div>
				<div class="composer-right">
					<button id="btn-stop" class="btn-danger hidden" title="Stop generation">■ Stop</button>
					<button id="btn-send" class="btn-primary" title="Send (Enter)">Send ↵</button>
				</div>
			</div>
		</footer>
	</div>
	<script nonce="${nonce}" src="${jsUri}"></script>
</body>
</html>`;
	}
}

function createEmptySession(mode: ChatMode): ChatSession {
	const now = Date.now();
	return {
		id: `sess_${now}_${crypto.randomBytes(3).toString('hex')}`,
		title: 'New Conversation',
		createdAt: now,
		updatedAt: now,
		mode,
		turns: [],
	};
}

const SHELL_LANGS = new Set(['bash', 'sh', 'shell', 'zsh', 'powershell', 'ps1', 'cmd', 'bat', 'console', 'terminal', 'text', 'plaintext', 'output', 'diff', 'mermaid']);
const NON_FILE_DOTTED_TOKENS = new Set([
	'node.js', 'next.js', 'vue.js', 'nuxt.js', 'react.js', 'express.js', 'three.js', 'd3.js', 'chart.js',
	'angular.js', 'svelte.js', 'solid.js', 'electron.js', 'alpine.js', 'p5.js', 'fabric.js', 'pixi.js',
	'e.g', 'i.e', 'etc.', 'vs.', 'console.log', 'res.json', 'res.send', 'req.body', 'process.env',
	'window.location', 'document.body', 'math.max', 'math.min', 'object.keys', 'array.from',
]);

function sanitizeExtractedFilePath(raw: string): string | undefined {
	let p = raw.trim().replace(/^['"`(<\[]+|['"`):>\],;]+$/g, '').trim();
	p = p.replace(/\\/g, '/').replace(/^\.\//, '');
	if (!p || p.length > 180 || p.includes('..') || p.startsWith('/') || /^[a-zA-Z]:/.test(p)) {
		return undefined;
	}
	if (/[\s*?<>|"]/.test(p)) {
		return undefined;
	}
	if (NON_FILE_DOTTED_TOKENS.has(p.toLowerCase()) || /^v\d+\.\d+/i.test(p)) {
		return undefined;
	}
	// Must look like a real filename with extension or well-known extensionless file
	const base = path.posix.basename(p);
	const hasExt = /\.[a-zA-Z][a-zA-Z0-9]{0,9}$/.test(base);
	const knownSpecial = /^(Dockerfile|Makefile|LICENSE|README)$/i.test(base);
	if (!hasExt && !knownSpecial) {
		return undefined;
	}
	return p;
}

/**
 * Extracts labeled file code blocks from an assistant's Markdown response so even local models
 * without native OpenAI function-calling support (e.g. gemma3:27b) create & update real files
 * directly inside the Project Explorer.
 */
export function extractFileBlocksFromMarkdown(markdown: string, userPrompt = ''): Array<{ path: string; content: string }> {
	const results = new Map<string, string>();
	// Match opening fence of 3+ backticks at line start and closing fence of equal length at line start
	const fenceRx = /^(`{3,})([^\r\n`]*)\r?\n([\s\S]*?)^\1[ \t]*$/gm;
	let match: RegExpExecArray | null;
	const unnamedCodeBlocks: Array<{ lang: string; code: string }> = [];

	while ((match = fenceRx.exec(markdown)) !== null) {
		const info = (match[2] ?? '').trim();
		const code = match[3] ?? '';
		if (!code.trim()) {
			continue;
		}

		const langToken = info.split(/[\s:]/)[0].toLowerCase();
		if (SHELL_LANGS.has(langToken) && !info.includes(':') && !info.includes('=')) {
			continue;
		}

		let filePath: string | undefined;

		// 1. Fence info string: ```html:index.html, ```file:src/app.ts, ```ts path="src/a.ts", ```index.html
		const colonMatch = /^[a-zA-Z0-9_+-]+:([^\s]+)$/.exec(info);
		if (colonMatch) {
			filePath = sanitizeExtractedFilePath(colonMatch[1]);
		}
		if (!filePath) {
			const attrMatch = /(?:path|file|filename)\s*=\s*["']?([^"'\s]+)["']?/i.exec(info);
			if (attrMatch) {
				filePath = sanitizeExtractedFilePath(attrMatch[1]);
			}
		}
		if (!filePath && info && !info.includes(' ') && info.includes('.')) {
			filePath = sanitizeExtractedFilePath(info);
		}

		// 2. First line comment inside code block: <!-- index.html -->, // src/app.ts, /* style.css */, # app.py
		if (!filePath) {
			const firstLine = code.split(/\r?\n/, 1)[0]?.trim() ?? '';
			const commentPatterns = [
				/^<!--\s*(?:file:\s*)?([^\s]+)\s*-->$/i,
				/^\/\*\s*(?:file:\s*)?([^\s]+)\s*\*\/$/i,
				/^\/\/\s*(?:file:\s*)?([^\s]+)$/i,
				/^#\s*(?:file:\s*)?([^\s]+)$/i,
			];
			for (const rx of commentPatterns) {
				const cm = rx.exec(firstLine);
				if (cm) {
					const candidate = sanitizeExtractedFilePath(cm[1]);
					if (candidate) {
						filePath = candidate;
						break;
					}
				}
			}
		}

		// 3. Explicit filename heading / bold / backtick / "File:" label in the 2 lines directly preceding the fence
		if (!filePath) {
			const before = markdown.slice(Math.max(0, match.index - 260), match.index);
			const prevLines = before.split(/\r?\n/).map(l => l.trim()).filter(Boolean).slice(-2).reverse();
			for (const line of prevLines) {
				const candidates: string[] = [];
				for (const bm of line.matchAll(/`([^`]+)`/g)) {
					candidates.push(bm[1]);
				}
				for (const bm of line.matchAll(/\*\*([^*]+)\*\*/g)) {
					candidates.push(bm[1]);
				}
				const explicitFileMatch = /^(?:#{1,6}\s*)?(?:\d+\.\s*|[-*]\s*)?(?:file|filename|create|update|save(?:\s+as)?)\s*:\s*([^\s:]+)/i.exec(line);
				if (explicitFileMatch) {
					candidates.push(explicitFileMatch[1]);
				}
				const headingOnly = line
					.replace(/^#{1,6}\s*/, '')
					.replace(/^(?:\d+\.\s*|[-*]\s*)/, '')
					.replace(/:$/, '')
					.trim();
				if (headingOnly && !headingOnly.includes(' ')) {
					candidates.push(headingOnly);
				}

				for (const c of candidates) {
					const ok = sanitizeExtractedFilePath(c);
					if (ok) {
						filePath = ok;
						break;
					}
				}
				if (filePath) {
					break;
				}
			}
		}

		if (filePath) {
			results.set(filePath, code);
		} else if (langToken) {
			unnamedCodeBlocks.push({ lang: langToken, code });
		}
	}

	// 4. Fallback for single-file "build me a webpage/app" or affirmative follow-up ("yes"/"go ahead") responses with unnamed code blocks
	if (results.size === 0 && unnamedCodeBlocks.length > 0 && /\b(build|create|make|generate|write|implement|yes|ok|okay|proceed|go ahead|do it)\b/i.test(userPrompt)) {
		for (const blk of unnamedCodeBlocks) {
			if (blk.lang === 'html' && !results.has('index.html') && /<html|<!doctype|<body/i.test(blk.code)) {
				results.set('index.html', blk.code);
			} else if (blk.lang === 'css' && !results.has('style.css')) {
				results.set('style.css', blk.code);
			} else if ((blk.lang === 'js' || blk.lang === 'javascript') && !results.has('script.js')) {
				results.set('script.js', blk.code);
			} else if ((blk.lang === 'ts' || blk.lang === 'typescript') && !results.has('index.ts')) {
				results.set('index.ts', blk.code);
			} else if ((blk.lang === 'py' || blk.lang === 'python') && !results.has('main.py')) {
				results.set('main.py', blk.code);
			}
		}
	}

	return [...results.entries()].map(([p, content]) => ({ path: p, content }));
}
