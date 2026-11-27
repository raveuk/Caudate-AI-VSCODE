/*---------------------------------------------------------------------------------------------
 *  Copyright (c) 2026 Rave Manji (Caudate IDE). All rights reserved.
 *  Licensed under the MIT License.
 *--------------------------------------------------------------------------------------------*/

import { spawn } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { BROWSER_TOOL_SCHEMAS, BuiltinBrowserAgent } from './browserAgent';
import { IgnoreAndSecurityService } from './ignoreService';
import { McpClientManager } from './mcpClient';
import { FileEditRecord, OpenAIToolSchema } from './types';
import { SemanticVectorIndex } from './vectorIndex';
import { WorkspaceIndex } from './workspaceIndex';

export const AGENT_TOOL_SCHEMAS: OpenAIToolSchema[] = [
	{
		type: 'function',
		function: {
			name: 'read_file',
			description: 'Read a file from the workspace with optional line range (1-based inclusive).',
			parameters: {
				type: 'object',
				properties: {
					path: { type: 'string', description: 'Relative or absolute path to the file.' },
					start_line: { type: 'number', description: 'Optional 1-based start line.' },
					end_line: { type: 'number', description: 'Optional 1-based end line.' },
				},
				required: ['path'],
			},
		},
	},
	{
		type: 'function',
		function: {
			name: 'write_file',
			description: 'Create a new file or completely overwrite an existing file with new content.',
			parameters: {
				type: 'object',
				properties: {
					path: { type: 'string', description: 'Relative or absolute path to the file.' },
					content: { type: 'string', description: 'Full text content of the file.' },
				},
				required: ['path', 'content'],
			},
		},
	},
	{
		type: 'function',
		function: {
			name: 'edit_file',
			description: 'Apply a surgical search-and-replace edit to an existing file. target must match existing text verbatim.',
			parameters: {
				type: 'object',
				properties: {
					path: { type: 'string', description: 'Relative or absolute path to the file.' },
					target: { type: 'string', description: 'Exact existing text to replace.' },
					replacement: { type: 'string', description: 'Replacement text.' },
				},
				required: ['path', 'target', 'replacement'],
			},
		},
	},
	{
		type: 'function',
		function: {
			name: 'delete_file',
			description: 'Delete an obsolete or temporary file from the workspace (reversible via Caudate Checkpoint/Undo).',
			parameters: {
				type: 'object',
				properties: {
					path: { type: 'string', description: 'Relative path to the file to delete.' },
				},
				required: ['path'],
			},
		},
	},
	{
		type: 'function',
		function: {
			name: 'rename_file',
			description: 'Rename or move a file or directory within the workspace.',
			parameters: {
				type: 'object',
				properties: {
					from: { type: 'string', description: 'Current relative path.' },
					to: { type: 'string', description: 'New relative path.' },
				},
				required: ['from', 'to'],
			},
		},
	},
	{
		type: 'function',
		function: {
			name: 'list_dir',
			description: 'List files and subdirectories inside a workspace directory.',
			parameters: {
				type: 'object',
				properties: {
					path: { type: 'string', description: 'Directory path relative to workspace root (defaults to ".").' },
				},
			},
		},
	},
	{
		type: 'function',
		function: {
			name: 'search_files',
			description: 'Search for exact text or regex pattern across workspace files.',
			parameters: {
				type: 'object',
				properties: {
					query: { type: 'string', description: 'Search text or regular expression.' },
					path: { type: 'string', description: 'Optional subdirectory to restrict search.' },
					is_regex: { type: 'boolean', description: 'Treat query as regular expression.' },
				},
				required: ['query'],
			},
		},
	},
	{
		type: 'function',
		function: {
			name: 'codebase_search',
			description: 'Semantic vector + hybrid search across the workspace to locate relevant modules, classes, functions, or concepts by natural language.',
			parameters: {
				type: 'object',
				properties: {
					query: { type: 'string', description: 'Natural language description of what you are looking for.' },
					top_k: { type: 'number', description: 'Maximum results to return (default 6).' },
				},
				required: ['query'],
			},
		},
	},
	{
		type: 'function',
		function: {
			name: 'web_search',
			description: 'Search the live web for documentation, library APIs, error fixes, or current information.',
			parameters: {
				type: 'object',
				properties: {
					query: { type: 'string', description: 'Search query.' },
				},
				required: ['query'],
			},
		},
	},
	{
		type: 'function',
		function: {
			name: 'fetch_url',
			description: 'Fetch and read the text content of an http(s) documentation page or web URL.',
			parameters: {
				type: 'object',
				properties: {
					url: { type: 'string', description: 'Full http:// or https:// URL to fetch.' },
				},
				required: ['url'],
			},
		},
	},
	{
		type: 'function',
		function: {
			name: 'get_diagnostics',
			description: 'Get compiler, linter, and language server errors/warnings from VS Code.',
			parameters: {
				type: 'object',
				properties: {
					path: { type: 'string', description: 'Optional relative file path filter.' },
				},
			},
		},
	},
	{
		type: 'function',
		function: {
			name: 'run_terminal_command',
			description: 'Execute a shell command in the workspace root (e.g. npm install, pip install, pytest, build, scaffold). Set background=true to start a long-running dev server or app in the visible Integrated Terminal without blocking.',
			parameters: {
				type: 'object',
				properties: {
					command: { type: 'string', description: 'Shell command to run.' },
					cwd: { type: 'string', description: 'Optional working directory relative to workspace root.' },
					background: { type: 'boolean', description: 'Set true for long-running dev servers/apps (e.g. npm run dev, python -m http.server) so they keep running in the Integrated Terminal.' },
					timeout_seconds: { type: 'number', description: 'Optional timeout in seconds for foreground commands (default 120, max 300).' },
				},
				required: ['command'],
			},
		},
	},
];

export interface ToolRunResult {
	output: string;
	isError?: boolean;
	editRecord?: FileEditRecord;
	screenshotDataUrl?: string;
}

export class CaudateDiffContentProvider implements vscode.TextDocumentContentProvider {
	private readonly contents = new Map<string, string>();
	private readonly _onDidChange = new vscode.EventEmitter<vscode.Uri>();
	public readonly onDidChange = this._onDidChange.event;

	public set(key: string, content: string): vscode.Uri {
		const uri = vscode.Uri.parse(`caudate-diff:${encodeURIComponent(key)}`);
		this.contents.set(uri.toString(), content);
		this._onDidChange.fire(uri);
		return uri;
	}

	public provideTextDocumentContent(uri: vscode.Uri): string {
		return this.contents.get(uri.toString()) ?? '';
	}
}

export class AgentToolExecutor {
	private readonly editRecords = new Map<string, FileEditRecord>();
	private readonly checkpoints = new Map<string, FileEditRecord[]>();

	constructor(
		private readonly workspaceIndex: WorkspaceIndex,
		private readonly diffProvider: CaudateDiffContentProvider,
		private readonly ignoreService: IgnoreAndSecurityService,
		private readonly mcpClient: McpClientManager,
		private readonly browserAgent: BuiltinBrowserAgent,
		private readonly vectorIndex?: SemanticVectorIndex
	) {}

	public getAllToolSchemas(includeBrowserTools = true): OpenAIToolSchema[] {
		return [
			...AGENT_TOOL_SCHEMAS,
			...(includeBrowserTools ? BROWSER_TOOL_SCHEMAS : []),
			...this.mcpClient.getToolSchemas(),
		];
	}

	public registerCheckpoint(checkpointId: string): void {
		if (!this.checkpoints.has(checkpointId)) {
			this.checkpoints.set(checkpointId, []);
		}
	}

	public getCheckpointEdits(checkpointId: string): FileEditRecord[] {
		return [...(this.checkpoints.get(checkpointId) ?? [])];
	}

	public getEditRecord(editId: string): FileEditRecord | undefined {
		return this.editRecords.get(editId);
	}

	public acceptAllInCheckpoint(checkpointId: string): void {
		for (const rec of this.checkpoints.get(checkpointId) ?? []) {
			if (!rec.reverted) {
				rec.accepted = true;
			}
		}
	}

	public async openEditDiff(editId: string): Promise<void> {
		const record = this.editRecords.get(editId);
		if (!record) {
			vscode.window.showWarningMessage('Diff record is no longer available in this session.');
			return;
		}
		const beforeUri = this.diffProvider.set(`${record.id}-before/${record.relativePath}`, record.beforeContent);
		const afterUri = fs.existsSync(record.absolutePath)
			? vscode.Uri.file(record.absolutePath)
			: this.diffProvider.set(`${record.id}-after/${record.relativePath}`, record.afterContent);
		await vscode.commands.executeCommand(
			'vscode.diff',
			beforeUri,
			afterUri,
			`${record.relativePath} (Before ↔ Caudate Edit)`
		);
	}

	public async revertEdit(editId: string): Promise<boolean> {
		const record = this.editRecords.get(editId);
		if (!record || record.reverted) {
			return false;
		}
		if (record.existedBefore) {
			await writeFileViaVscodeFs(record.absolutePath, record.beforeContent);
		} else if (vscode.workspace?.fs && typeof vscode.workspace.fs.delete === 'function') {
			await vscode.workspace.fs.delete(vscode.Uri.file(record.absolutePath), { useTrash: false });
		} else {
			await fs.promises.rm(record.absolutePath, { force: true });
		}
		void vscode.commands.executeCommand('workbench.files.action.refreshFilesExplorer');
		record.reverted = true;
		return true;
	}

	public async restoreCheckpoint(checkpointId: string): Promise<number> {
		const records = this.checkpoints.get(checkpointId);
		if (!records || records.length === 0) {
			return 0;
		}
		let count = 0;
		for (let i = records.length - 1; i >= 0; i--) {
			const ok = await this.revertEdit(records[i].id);
			if (ok) {
				count++;
			}
		}
		return count;
	}

	public moveCommandToTerminal(command: string): void {
		const root = this.workspaceIndex.getWorkspaceRoot();
		const term = vscode.window.activeTerminal ?? vscode.window.createTerminal({ name: 'Caudate Agent', cwd: root });
		term.show(true);
		term.sendText(command, true);
	}

	public describeToolCall(name: string, args: Record<string, unknown>): { summary: string; argsPreview: string; command?: string } {
		switch (name) {
			case 'read_file':
				return { summary: `Read ${String(args.path ?? '')}`, argsPreview: JSON.stringify(args) };
			case 'write_file':
				return { summary: `Write ${String(args.path ?? '')}`, argsPreview: String(args.path ?? '') };
			case 'edit_file':
				return { summary: `Edit ${String(args.path ?? '')}`, argsPreview: String(args.path ?? '') };
			case 'delete_file':
				return { summary: `Delete ${String(args.path ?? '')}`, argsPreview: String(args.path ?? '') };
			case 'rename_file':
				return { summary: `Move ${String(args.from ?? '')} → ${String(args.to ?? '')}`, argsPreview: JSON.stringify(args) };
			case 'list_dir':
				return { summary: `List ${String(args.path ?? '.')}`, argsPreview: String(args.path ?? '.') };
			case 'search_files':
				return { summary: `Search "${String(args.query ?? '')}"`, argsPreview: JSON.stringify(args) };
			case 'codebase_search':
				return { summary: `Codebase Search "${String(args.query ?? '')}"`, argsPreview: JSON.stringify(args) };
			case 'web_search':
				return { summary: `Web Search "${String(args.query ?? '')}"`, argsPreview: String(args.query ?? '') };
			case 'fetch_url':
				return { summary: `Fetch ${String(args.url ?? '')}`, argsPreview: String(args.url ?? '') };
			case 'get_diagnostics':
				return { summary: args.path ? `Diagnostics: ${String(args.path)}` : 'Workspace Diagnostics', argsPreview: String(args.path ?? 'all') };
			case 'run_terminal_command':
				return { summary: `${args.background ? 'Start (bg): ' : 'Run: '}${String(args.command ?? '')}`, argsPreview: String(args.command ?? ''), command: String(args.command ?? '') };
			case 'browser_navigate':
				return { summary: `Browser → ${String(args.url ?? '')}`, argsPreview: String(args.url ?? '') };
			case 'browser_click':
				return { summary: `Browser Click ${String(args.selector ?? '')}`, argsPreview: String(args.selector ?? '') };
			case 'browser_type':
				return { summary: `Browser Type ${String(args.selector ?? '')}`, argsPreview: JSON.stringify(args) };
			case 'browser_screenshot':
				return { summary: args.url ? `Screenshot ${String(args.url)}` : 'Browser Screenshot', argsPreview: String(args.url ?? 'active page') };
			case 'browser_evaluate':
				return { summary: 'Browser Evaluate JS', argsPreview: String(args.expression ?? '').slice(0, 120) };
			default:
				if (name.startsWith('mcp__')) {
					const parts = name.split('__');
					return { summary: `MCP [${parts[1] ?? 'server'}] ${parts.slice(2).join('_')}`, argsPreview: JSON.stringify(args) };
				}
				return { summary: name, argsPreview: JSON.stringify(args) };
		}
	}

	public async execute(
		name: string,
		args: Record<string, unknown>,
		checkpointId: string,
		signal?: AbortSignal,
		onLiveOutput?: (chunk: string) => void
	): Promise<ToolRunResult> {
		try {
			if (this.browserAgent.isBrowserTool(name)) {
				const res = await this.browserAgent.execute(name, args, this.workspaceIndex.getWorkspaceRoot());
				return { output: res.output, isError: res.isError, screenshotDataUrl: res.screenshotDataUrl };
			}
			if (this.mcpClient.hasTool(name)) {
				const out = await this.mcpClient.callTool(name, args);
				return { output: out };
			}

			switch (name) {
				case 'read_file':
					return await this.runReadFile(args);
				case 'write_file':
					return await this.runWriteFile(args, checkpointId);
				case 'edit_file':
					return await this.runEditFile(args, checkpointId);
				case 'delete_file':
					return await this.runDeleteFile(args, checkpointId);
				case 'rename_file':
					return await this.runRenameFile(args);
				case 'list_dir':
					return await this.runListDir(args);
				case 'search_files':
					return await this.runSearchFiles(args);
				case 'codebase_search':
					return await this.runCodebaseSearch(args);
				case 'web_search':
					return { output: await this.workspaceIndex.searchWeb(String(args.query ?? '')) };
				case 'fetch_url':
					return { output: await this.workspaceIndex.fetchAndCacheDoc(String(args.url ?? '')) };
				case 'get_diagnostics':
					return { output: this.workspaceIndex.collectDiagnostics(typeof args.path === 'string' ? args.path : undefined) };
				case 'run_terminal_command':
					return await this.runTerminalCommand(args, signal, onLiveOutput);
				default:
					return { output: `Unknown tool: ${name}`, isError: true };
			}
		} catch (err) {
			return {
				output: `Tool ${name} error: ${err instanceof Error ? err.message : String(err)}`,
				isError: true,
			};
		}
	}

	private assertSafe(relativePath: string): void {
		const respect = vscode.workspace.getConfiguration('caudate').get<boolean>('privacy.respectIgnoreFiles', true);
		this.ignoreService.assertAllowedPath(relativePath, this.workspaceIndex.getWorkspaceRoot(), respect);
	}

	private async runReadFile(args: Record<string, unknown>): Promise<ToolRunResult> {
		const filePath = String(args.path ?? '');
		const { absolutePath, relativePath } = this.workspaceIndex.resolvePath(filePath);
		this.assertSafe(relativePath);
		const content = await fs.promises.readFile(absolutePath, 'utf8');
		const lines = content.split(/\r?\n/);
		const start = Math.max(1, Number(args.start_line) || 1);
		const end = Math.min(lines.length, Number(args.end_line) || Math.min(lines.length, start + 299));
		const numbered = lines
			.slice(start - 1, end)
			.map((line, i) => `${start + i}: ${line}`)
			.join('\n');
		return {
			output: `File: ${relativePath} (lines ${start}-${end} of ${lines.length})\n${numbered}`,
		};
	}

	private async runWriteFile(args: Record<string, unknown>, checkpointId: string): Promise<ToolRunResult> {
		const filePath = String(args.path ?? '');
		const newContent = String(args.content ?? '');
		if (!this.workspaceIndex.getWorkspaceRoot()) {
			const genericDirs = new Set(['src', 'app', 'lib', 'components', 'pages', 'public', 'styles', 'scripts', 'utils', 'test', 'tests', 'assets', 'css', 'js']);
			const topSegment = filePath.replace(/\\/g, '/').split('/').find(s => s && s !== '.' && !s.includes('.'));
			const suggested = topSegment && !genericDirs.has(topSegment.toLowerCase()) ? topSegment : undefined;
			await this.workspaceIndex.ensureWorkspaceFolder(suggested, true);
		}
		const { absolutePath, relativePath } = this.workspaceIndex.resolvePath(filePath);
		this.assertSafe(relativePath);

		let existedBefore = false;
		let beforeContent = '';
		try {
			beforeContent = await fs.promises.readFile(absolutePath, 'utf8');
			existedBefore = true;
		} catch (err) {
			if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
				existedBefore = false;
			} else {
				existedBefore = fs.existsSync(absolutePath);
			}
		}

		await writeFileViaVscodeFs(absolutePath, newContent);
		await revealAndOpenWrittenFile(absolutePath);

		const record = this.recordEdit(checkpointId, relativePath, absolutePath, existedBefore, beforeContent, newContent);
		return {
			output: `${existedBefore ? 'Updated' : 'Created'} ${relativePath} (+${record.addedLines} -${record.removedLines})`,
			editRecord: record,
		};
	}

	private async runEditFile(args: Record<string, unknown>, checkpointId: string): Promise<ToolRunResult> {
		const filePath = String(args.path ?? '');
		const target = String(args.target ?? '');
		const replacement = String(args.replacement ?? '');
		if (!target) {
			return { output: 'edit_file requires a non-empty target string.', isError: true };
		}

		const { absolutePath, relativePath } = this.workspaceIndex.resolvePath(filePath);
		this.assertSafe(relativePath);
		const beforeContent = await fs.promises.readFile(absolutePath, 'utf8');

		let afterContent: string;
		if (beforeContent.includes(target)) {
			afterContent = beforeContent.replace(target, () => replacement);
		} else {
			const normBefore = beforeContent.replace(/\r\n/g, '\n');
			const normTarget = target.replace(/\r\n/g, '\n');
			if (!normBefore.includes(normTarget)) {
				return {
					output: `Target snippet not found in ${relativePath}. Please call read_file first to verify exact text.`,
					isError: true,
				};
			}
			const usesCrlf = beforeContent.includes('\r\n');
			const normRepl = replacement.replace(/\r\n/g, '\n');
			afterContent = normBefore.replace(normTarget, () => normRepl);
			if (usesCrlf) {
				afterContent = afterContent.replace(/\n/g, '\r\n');
			}
		}

		await writeFileViaVscodeFs(absolutePath, afterContent);
		await revealAndOpenWrittenFile(absolutePath);
		const record = this.recordEdit(checkpointId, relativePath, absolutePath, true, beforeContent, afterContent);
		return {
			output: `Edited ${relativePath} (+${record.addedLines} -${record.removedLines})`,
			editRecord: record,
		};
	}

	private async runDeleteFile(args: Record<string, unknown>, checkpointId: string): Promise<ToolRunResult> {
		const filePath = String(args.path ?? '');
		const { absolutePath, relativePath } = this.workspaceIndex.resolvePath(filePath);
		this.assertSafe(relativePath);

		const stat = await fs.promises.stat(absolutePath);
		if (!stat.isFile()) {
			return { output: `delete_file only deletes files (not directories): ${relativePath}`, isError: true };
		}
		const beforeContent = await fs.promises.readFile(absolutePath, 'utf8');
		if (vscode.workspace?.fs && typeof vscode.workspace.fs.delete === 'function') {
			await vscode.workspace.fs.delete(vscode.Uri.file(absolutePath), { useTrash: false });
		} else {
			await fs.promises.rm(absolutePath, { force: true });
		}
		void vscode.commands.executeCommand('workbench.files.action.refreshFilesExplorer');
		const record = this.recordEdit(checkpointId, relativePath, absolutePath, true, beforeContent, '');
		return {
			output: `Deleted ${relativePath} (-${record.removedLines} lines; reversible via Checkpoint/Revert)`,
			editRecord: record,
		};
	}

	private async runRenameFile(args: Record<string, unknown>): Promise<ToolRunResult> {
		const fromRaw = String(args.from ?? '');
		const toRaw = String(args.to ?? '');
		if (!fromRaw || !toRaw) {
			return { output: 'rename_file requires both "from" and "to" paths.', isError: true };
		}
		const src = this.workspaceIndex.resolvePath(fromRaw);
		const dst = this.workspaceIndex.resolvePath(toRaw);
		this.assertSafe(src.relativePath);
		this.assertSafe(dst.relativePath);

		await fs.promises.mkdir(path.dirname(dst.absolutePath), { recursive: true });
		if (vscode.workspace?.fs && typeof vscode.workspace.fs.rename === 'function') {
			await vscode.workspace.fs.rename(vscode.Uri.file(src.absolutePath), vscode.Uri.file(dst.absolutePath), { overwrite: false });
		} else {
			await fs.promises.rename(src.absolutePath, dst.absolutePath);
		}
		void vscode.commands.executeCommand('workbench.files.action.refreshFilesExplorer');
		return { output: `Renamed ${src.relativePath} → ${dst.relativePath}` };
	}

	private async runCodebaseSearch(args: Record<string, unknown>): Promise<ToolRunResult> {
		const query = String(args.query ?? '').trim();
		if (!query) {
			return { output: 'Empty codebase_search query.', isError: true };
		}
		const topK = Math.max(1, Math.min(15, Number(args.top_k) || 6));
		if (this.vectorIndex) {
			const hits = await this.vectorIndex.search(query, topK);
			if (hits.length === 0) {
				return { output: `No semantic/lexical matches found for "${query}".` };
			}
			const formatted = hits.map(h => `File: ${h.relativePath}:${h.startLine}-${h.endLine}\n${h.snippet}`).join('\n\n');
			return { output: formatted };
		}
		const fallbackHits = await this.workspaceIndex.searchCodebase(query, topK);
		if (fallbackHits.length === 0) {
			return { output: `No matches found for "${query}".` };
		}
		return {
			output: fallbackHits.map(h => `File: ${h.relativePath}\n${h.snippet}`).join('\n\n'),
		};
	}

	private async runListDir(args: Record<string, unknown>): Promise<ToolRunResult> {
		const target = typeof args.path === 'string' && args.path.trim() ? args.path : '.';
		if (!this.workspaceIndex.getWorkspaceRoot()) {
			await this.workspaceIndex.ensureWorkspaceFolder(undefined, true);
		}
		const summary = await this.workspaceIndex.buildFolderSummary(target);
		return { output: summary };
	}

	private async runSearchFiles(args: Record<string, unknown>): Promise<ToolRunResult> {
		const query = String(args.query ?? '');
		if (!query) {
			return { output: 'Empty search query.', isError: true };
		}
		const subPath = typeof args.path === 'string' && args.path.trim() ? args.path.trim().replace(/\\/g, '/') : '';
		const isRegex = Boolean(args.is_regex);
		const regex = isRegex ? new RegExp(query, 'i') : undefined;
		const lowerQuery = query.toLowerCase();

		const root = this.workspaceIndex.getWorkspaceRoot();
		if (!root) {
			return { output: 'No workspace folder open.', isError: true };
		}

		const files = await this.workspaceIndex.listWorkspaceFiles(400);
		const matches: string[] = [];

		for (const rel of files) {
			if (subPath && !rel.startsWith(subPath)) {
				continue;
			}
			const full = path.join(root, rel);
			let content: string;
			try {
				const stat = await fs.promises.stat(full);
				if (stat.size > 200_000) {
					continue;
				}
				content = await fs.promises.readFile(full, 'utf8');
			} catch {
				continue;
			}

			const lines = content.split(/\r?\n/);
			for (let i = 0; i < lines.length; i++) {
				const line = lines[i];
				const matched = regex ? regex.test(line) : line.toLowerCase().includes(lowerQuery);
				if (matched) {
					matches.push(`${rel}:${i + 1}: ${line.trim().slice(0, 180)}`);
					if (matches.length >= 60) {
						return { output: matches.join('\n') + '\n... (truncated at 60 matches)' };
					}
				}
			}
		}

		return {
			output: matches.length > 0 ? matches.join('\n') : `No matches found for "${query}".`,
		};
	}

	private async runTerminalCommand(
		args: Record<string, unknown>,
		signal?: AbortSignal,
		onLiveOutput?: (chunk: string) => void
	): Promise<ToolRunResult> {
		const command = String(args.command ?? '').trim();
		if (!command) {
			return { output: 'Empty command.', isError: true };
		}
		const root = this.workspaceIndex.getWorkspaceRoot() ?? await this.workspaceIndex.ensureWorkspaceFolder(undefined, true);
		const cwd = typeof args.cwd === 'string' && args.cwd.trim()
			? this.workspaceIndex.resolvePath(args.cwd).absolutePath
			: root || os.homedir();

		// Background mode for dev servers / long-running apps (runs live in visible VS Code Integrated Terminal)
		if (args.background === true && typeof vscode.window?.createTerminal === 'function') {
			const term = vscode.window.createTerminal({ name: 'Caudate App', cwd });
			term.show(true);
			term.sendText(command, true);
			await new Promise(r => setTimeout(r, 2000));
			void vscode.commands.executeCommand('workbench.files.action.refreshFilesExplorer');
			const out = `Started background process in Integrated Terminal "Caudate App" (cwd: ${cwd}):\n  ${command}\nThe process is running live. You can inspect it in the Terminal panel or open its localhost URL with browser_navigate.`;
			this.workspaceIndex.recordTerminalOutput(command, out);
			return { output: out };
		}

		const timeoutSec = Math.max(10, Math.min(300, Number(args.timeout_seconds) || 120));

		return await new Promise<ToolRunResult>(resolve => {
			const isWin = process.platform === 'win32';
			const shell = isWin ? 'powershell.exe' : '/bin/sh';
			const shellArgs = isWin ? ['-NoProfile', '-Command', command] : ['-c', command];
			const child = spawn(shell, shellArgs, { cwd, env: process.env });

			let stdout = '';
			let stderr = '';
			let combinedLive = '';
			let finished = false;
			const MAX_OUT = 16_000;

			const finish = (code: number | null, suffix = '') => {
				if (finished) {
					return;
				}
				finished = true;
				clearTimeout(timeout);
				void vscode.commands.executeCommand('workbench.files.action.refreshFilesExplorer');
				const parts: string[] = [`Exit code: ${code ?? -1}`];
				if (stdout.trim()) {
					parts.push(`STDOUT:\n${stdout.slice(0, MAX_OUT)}`);
				}
				if (stderr.trim()) {
					parts.push(`STDERR:\n${stderr.slice(0, MAX_OUT)}`);
				}
				if (suffix) {
					parts.push(suffix);
				}
				const output = parts.join('\n\n');
				this.workspaceIndex.recordTerminalOutput(command, output);
				resolve({
					output,
					isError: code !== 0,
				});
			};

			const timeout = setTimeout(() => {
				child.kill();
				finish(-1, `(Timed out after ${timeoutSec}s — for dev servers, call run_terminal_command with background: true)`);
			}, timeoutSec * 1000);

			signal?.addEventListener('abort', () => {
				child.kill();
				finish(-1, '(Cancelled by user)');
			}, { once: true });

			child.stdout.on('data', chunk => {
				const s = chunk.toString('utf8');
				if (stdout.length < MAX_OUT) {
					stdout += s;
				}
				if (combinedLive.length < 4000) {
					combinedLive += s;
					onLiveOutput?.(combinedLive);
				}
			});
			child.stderr.on('data', chunk => {
				const s = chunk.toString('utf8');
				if (stderr.length < MAX_OUT) {
					stderr += s;
				}
				if (combinedLive.length < 4000) {
					combinedLive += s;
					onLiveOutput?.(combinedLive);
				}
			});
			child.on('error', err => finish(-1, err.message));
			child.on('close', code => finish(code));
		});
	}

	private recordEdit(
		checkpointId: string,
		relativePath: string,
		absolutePath: string,
		existedBefore: boolean,
		beforeContent: string,
		afterContent: string
	): FileEditRecord {
		const { added, removed } = computeLineStats(beforeContent, afterContent);
		const record: FileEditRecord = {
			id: `edit_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
			relativePath,
			absolutePath,
			existedBefore,
			beforeContent,
			afterContent,
			addedLines: added,
			removedLines: removed,
			reverted: false,
		};
		this.editRecords.set(record.id, record);
		const list = this.checkpoints.get(checkpointId) ?? [];
		list.push(record);
		this.checkpoints.set(checkpointId, list);
		return record;
	}
}

function computeLineStats(before: string, after: string): { added: number; removed: number } {
	const beforeLines = before ? before.split(/\r?\n/) : [];
	const afterLines = after ? after.split(/\r?\n/) : [];
	const beforeMap = new Map<string, number>();
	for (const line of beforeLines) {
		beforeMap.set(line, (beforeMap.get(line) ?? 0) + 1);
	}
	let common = 0;
	for (const line of afterLines) {
		const c = beforeMap.get(line) ?? 0;
		if (c > 0) {
			common++;
			beforeMap.set(line, c - 1);
		}
	}
	return {
		added: Math.max(0, afterLines.length - common),
		removed: Math.max(0, beforeLines.length - common),
	};
}

/**
 * Writes through VS Code's native FileService (`vscode.workspace.fs`) when available
 * so the Project Explorer updates immediately without waiting for OS file watchers.
 */
async function writeFileViaVscodeFs(absolutePath: string, content: string): Promise<void> {
	const dirPath = path.dirname(absolutePath);
	if (vscode.workspace?.fs && typeof vscode.workspace.fs.writeFile === 'function') {
		await vscode.workspace.fs.createDirectory(vscode.Uri.file(dirPath));
		await vscode.workspace.fs.writeFile(vscode.Uri.file(absolutePath), Buffer.from(content, 'utf8'));
	} else {
		await fs.promises.mkdir(dirPath, { recursive: true });
		await fs.promises.writeFile(absolutePath, content, 'utf8');
	}
}

async function revealAndOpenWrittenFile(absolutePath: string): Promise<void> {
	try {
		const fileUri = vscode.Uri.file(absolutePath);
		void vscode.commands.executeCommand('workbench.files.action.refreshFilesExplorer');
		if (vscode.workspace?.workspaceFolders && vscode.workspace.workspaceFolders.length > 0) {
			void vscode.commands.executeCommand('revealInExplorer', fileUri);
		}
		if (typeof vscode.workspace?.openTextDocument === 'function' && typeof vscode.window?.showTextDocument === 'function') {
			const doc = await vscode.workspace.openTextDocument(fileUri);
			await vscode.window.showTextDocument(doc, { preview: false, preserveFocus: true });
		}
	} catch {
		// Non-fatal UI reveal/open error
	}
}
