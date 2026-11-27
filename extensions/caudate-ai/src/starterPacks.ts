/*---------------------------------------------------------------------------------------------
 *  Copyright (c) 2026 Rave Manji (Caudate IDE). All rights reserved.
 *  Licensed under the MIT License.
 *--------------------------------------------------------------------------------------------*/

import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';

const CURRENT_APP_VERSION = '1.0.0';
const RELEASES_API_URL = 'https://api.github.com/repos/raveuk/Caudate-AI-VSCODE/releases/latest';
const RELEASES_PAGE_URL = 'https://github.com/raveuk/Caudate-AI-VSCODE/releases';
const ISSUES_URL = 'https://github.com/raveuk/Caudate-AI-VSCODE/issues/new';

export interface StarterPacksInfo {
	currentVersion: string;
	releasesUrl: string;
	issuesUrl: string;
	packs: Array<{
		id: string;
		name: string;
		tagline: string;
		filesCount: number;
	}>;
}

export interface UpdateCheckResult {
	currentVersion: string;
	latestVersion: string;
	updateAvailable: boolean;
	releaseUrl: string;
	downloadUrl?: string;
	releaseNotes?: string;
	error?: string;
}

interface StarterPackDefinition {
	id: string;
	name: string;
	tagline: string;
	files: Record<string, string>;
}

const STARTER_PACKS: readonly StarterPackDefinition[] = [
	{
		id: 'fullstack-ts',
		name: 'Full-Stack TypeScript / React / Next.js',
		tagline: 'Strict TS rules, React component & API route skills, /refactor & /test commands',
		files: {
			'.caudaterules': `# Caudate IDE — Full-Stack TypeScript Rules
- Always use strict TypeScript types; avoid \`any\` unless justified.
- Prefer pure, composable functions and small single-responsibility React components.
- Validate all external API inputs at the boundary (e.g., Zod or explicit guards).
- Never hardcode secrets or tokens; read from environment variables.
- When editing UI components, preserve accessibility (ARIA labels, keyboard navigation).
`,
			'.caudate/commands/refactor.md': `Refactor the active file or selection for readability, strict typing, and zero behavioral regressions.
1. Identify duplicated logic or deeply nested branches.
2. Extract clean helper functions with explicit return types.
3. Preserve public exports and run typecheck/tests afterward.
`,
			'.caudate/commands/test.md': `Generate focused unit tests for the active file covering happy paths, boundary conditions, and error handling. Match the repository's existing test runner (Vitest / Jest / Node test runner).
`,
			'.caudate/skills/react-component.md': `---
name: React Component Engineering
globs: **/*.tsx
---
- Keep server/data fetching separate from presentational JSX where possible.
- Memoize expensive derived values only when measured; avoid stale closures in \`useEffect\`.
- Always handle loading, empty, and error states cleanly.
`,
		},
	},
	{
		id: 'python-ai',
		name: 'Python / FastAPI / AI Engineering',
		tagline: 'Typed Python 3.11+ rules, async FastAPI & pytest skills, /pytest command',
		files: {
			'.caudaterules': `# Caudate IDE — Python & AI Engineering Rules
- Use Python 3.11+ type annotations (\`list[str]\`, \`dict[str, Any]\`, \`X | None\`).
- Keep FastAPI route handlers thin; put business logic in dedicated service modules.
- Use Pydantic v2 models for request/response validation and settings management.
- Prefer \`pathlib.Path\`, structured logging, and explicit exception handling over bare \`except:\`.
`,
			'.caudate/commands/pytest.md': `Write comprehensive pytest tests for the active Python module using fixtures and parametrized edge cases. Run pytest to verify all tests pass.
`,
			'.caudate/skills/fastapi-service.md': `---
name: FastAPI Service Best Practices
globs: **/*.py
---
- Avoid blocking I/O inside \`async def\` endpoints; use async clients or threadpool offloading.
- Return consistent HTTP status codes and structured error responses.
- Never log raw API keys, bearer tokens, or PII.
`,
		},
	},
	{
		id: 'security-audit',
		name: 'Security Audit & Hardening Pack',
		tagline: 'OWASP Top 10 audit rules, .caudateignore secret shield, /audit & /harden commands',
		files: {
			'.caudateignore': `# Caudate IDE — Secret & Credential Shield
.env
.env.*
*.pem
*.key
*.p12
*.pfx
id_rsa*
id_ed25519*
secrets.*
credentials.json
*.sqlite
`,
			'.caudate/commands/audit.md': `Perform a thorough defensive security audit of the active file or git diff:
1. Check for injection risks (SQL, command/shell, XSS, template injection, path traversal).
2. Check for SSRF, unsafe URL schemes, weak cryptography, and ReDoS regexes.
3. Check for hardcoded secrets, auth/authorization gaps, and missing input validation.
4. Report findings ordered by severity (Critical -> High -> Medium -> Low) with exact file:line fixes.
`,
			'.caudate/commands/harden.md': `Apply minimal, surgical security fixes for any vulnerabilities in the active file while preserving public API compatibility, then verify builds/tests pass.
`,
			'.caudate/skills/owasp-guardrails.md': `---
name: OWASP Defensive Coding Guardrails
globs: **/*
---
- Always validate and normalize file paths against the intended base directory.
- Prefer parameterized queries and argument arrays (\`execFile\` / \`spawn(..., { shell: false })\`) over shell interpolation.
- Escape untrusted text before rendering into HTML and enforce strict URL protocol allowlists (\`http:\` / \`https:\`).
`,
		},
	},
	{
		id: 'devops-linux',
		name: 'DevOps / Docker / Linux & CI Pack',
		tagline: 'Multi-stage Dockerfile & GitHub Actions security rules, /ci-check & /dockerize commands',
		files: {
			'.caudate/commands/dockerize.md': `Create a secure, minimal multi-stage Dockerfile and .dockerignore for this project:
- Pin base images, run as a non-root user, avoid copying .env/.git, and minimize final layer size.
`,
			'.caudate/commands/ci-check.md': `Review GitHub Actions workflows in .github/workflows/ for least-privilege permissions, pinned action SHAs, safe secret handling, and caching efficiency.
`,
			'.caudate/skills/shell-and-ci.md': `---
name: Safe Shell & CI Scripting
globs: **/*.sh, **/*.yml, **/*.yaml, **/Dockerfile*
---
- Start bash scripts with \`set -euo pipefail\` and quote all variable expansions (\`"$VAR"\`).
- In GitHub Actions, set top-level \`permissions: {}\` and grant minimal per-job permissions.
- Never interpolate untrusted PR titles/comments directly inside \`run:\` blocks; pass them via \`env:\`.
`,
		},
	},
];

export class StarterPacksAndSyncService {
	public getInfo(): StarterPacksInfo {
		return {
			currentVersion: CURRENT_APP_VERSION,
			releasesUrl: RELEASES_PAGE_URL,
			issuesUrl: ISSUES_URL,
			packs: STARTER_PACKS.map(pk => ({
				id: pk.id,
				name: pk.name,
				tagline: pk.tagline,
				filesCount: Object.keys(pk.files).length,
			})),
		};
	}

	public async installStarterPack(packId: string, workspaceRoot?: string): Promise<{ ok: boolean; message: string }> {
		if (!workspaceRoot) {
			return { ok: false, message: 'Open or select a folder first to install a Starter Pack.' };
		}
		const pack = STARTER_PACKS.find(p => p.id === packId);
		if (!pack) {
			return { ok: false, message: `Unknown Starter Pack: ${packId}` };
		}

		const written: string[] = [];
		const skipped: string[] = [];
		const resolvedRoot = path.resolve(workspaceRoot);

		for (const [relPath, content] of Object.entries(pack.files)) {
			const targetAbs = path.resolve(resolvedRoot, relPath);
			const relCheck = path.relative(resolvedRoot, targetAbs);
			if (relCheck.startsWith('..') || path.isAbsolute(relCheck)) {
				continue;
			}
			if (fs.existsSync(targetAbs)) {
				skipped.push(relPath);
				continue;
			}
			await fs.promises.mkdir(path.dirname(targetAbs), { recursive: true });
			await fs.promises.writeFile(targetAbs, content, 'utf8');
			written.push(relPath);
		}

		if (written.length === 0) {
			return {
				ok: true,
				message: `All ${skipped.length} files from "${pack.name}" already exist in this folder (${skipped.join(', ')}).`,
			};
		}
		const skipNote = skipped.length > 0 ? ` (kept existing: ${skipped.join(', ')})` : '';
		return {
			ok: true,
			message: `Installed "${pack.name}": ${written.join(', ')}${skipNote}.`,
		};
	}

	public async exportEncryptedBundle(bundleData: Record<string, unknown>): Promise<{ ok: boolean; message: string }> {
		const passphrase = await vscode.window.showInputBox({
			title: 'Caudate IDE — Encrypt Sync Bundle',
			prompt: 'Enter a passphrase (at least 8 characters) to encrypt your Caudate settings & Notepads',
			password: true,
			validateInput: v => (v.length < 8 ? 'Passphrase must be at least 8 characters.' : undefined),
		});
		if (!passphrase) {
			return { ok: false, message: 'Export cancelled.' };
		}

		const saveUri = await vscode.window.showSaveDialog({
			title: 'Save Caudate Encrypted Sync Bundle',
			defaultUri: vscode.Uri.file(path.join(process.env.USERPROFILE || process.env.HOME || '.', 'caudate-backup.caudate-sync')),
			filters: { 'Caudate Sync Bundle': ['caudate-sync', 'json'] },
		});
		if (!saveUri) {
			return { ok: false, message: 'Export cancelled.' };
		}

		const salt = crypto.randomBytes(16);
		const iv = crypto.randomBytes(12);
		const key = crypto.scryptSync(passphrase, salt, 32);
		const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
		const plaintext = JSON.stringify({
			format: 'caudate-sync',
			version: 1,
			exportedAt: new Date().toISOString(),
			data: bundleData,
		});
		const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
		const tag = cipher.getAuthTag();

		const envelope = {
			format: 'caudate-sync',
			cipher: 'aes-256-gcm',
			kdf: 'scrypt',
			salt: salt.toString('base64'),
			iv: iv.toString('base64'),
			tag: tag.toString('base64'),
			ciphertext: encrypted.toString('base64'),
		};

		try {
			await fs.promises.writeFile(saveUri.fsPath, JSON.stringify(envelope, null, 2) + '\n', 'utf8');
			return { ok: true, message: `Encrypted sync bundle saved to ${path.basename(saveUri.fsPath)}.` };
		} catch (err) {
			return { ok: false, message: `Could not save sync bundle: ${err instanceof Error ? err.message : String(err)}` };
		}
	}

	public async importEncryptedBundle(): Promise<{ ok: boolean; message: string; data?: Record<string, unknown> }> {
		const picked = await vscode.window.showOpenDialog({
			title: 'Select Caudate Encrypted Sync Bundle',
			canSelectMany: false,
			filters: { 'Caudate Sync Bundle': ['caudate-sync', 'caudate-pro-sync', 'json'] },
		});
		if (!picked || picked.length === 0) {
			return { ok: false, message: 'Import cancelled.' };
		}

		const passphrase = await vscode.window.showInputBox({
			title: 'Caudate IDE — Decrypt Sync Bundle',
			prompt: 'Enter the passphrase used when exporting this sync bundle',
			password: true,
		});
		if (!passphrase) {
			return { ok: false, message: 'Import cancelled.' };
		}

		try {
			const raw = await fs.promises.readFile(picked[0].fsPath, 'utf8');
			const envelope = JSON.parse(raw) as {
				format?: string;
				salt?: string;
				iv?: string;
				tag?: string;
				ciphertext?: string;
			};
			if ((envelope.format !== 'caudate-sync' && envelope.format !== 'caudate-pro-sync') || !envelope.salt || !envelope.iv || !envelope.tag || !envelope.ciphertext) {
				return { ok: false, message: 'Selected file is not a valid .caudate-sync bundle.' };
			}
			const key = crypto.scryptSync(passphrase, Buffer.from(envelope.salt, 'base64'), 32);
			const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(envelope.iv, 'base64'));
			decipher.setAuthTag(Buffer.from(envelope.tag, 'base64'));
			const decrypted = Buffer.concat([
				decipher.update(Buffer.from(envelope.ciphertext, 'base64')),
				decipher.final(),
			]).toString('utf8');
			const parsed = JSON.parse(decrypted) as { data?: Record<string, unknown> };
			if (!parsed.data || typeof parsed.data !== 'object') {
				return { ok: false, message: 'Decrypted bundle did not contain valid settings data.' };
			}
			return {
				ok: true,
				message: `Restored settings & Notepads from ${path.basename(picked[0].fsPath)}.`,
				data: parsed.data,
			};
		} catch {
			return { ok: false, message: 'Failed to decrypt bundle — check that your passphrase is correct.' };
		}
	}

	public async checkForUpdates(): Promise<UpdateCheckResult> {
		try {
			const res = await fetch(RELEASES_API_URL, {
				headers: {
					'User-Agent': `CaudateIDE/${CURRENT_APP_VERSION}`,
					'Accept': 'application/vnd.github+json',
				},
				signal: AbortSignal.timeout(10_000),
			});
			if (!res.ok) {
				return {
					currentVersion: CURRENT_APP_VERSION,
					latestVersion: CURRENT_APP_VERSION,
					updateAvailable: false,
					releaseUrl: RELEASES_PAGE_URL,
					error: `Could not check GitHub Releases (HTTP ${res.status}).`,
				};
			}
			const data = await res.json() as {
				tag_name?: string;
				html_url?: string;
				body?: string;
				assets?: Array<{ name?: string; browser_download_url?: string }>;
			};
			const latest = String(data.tag_name ?? CURRENT_APP_VERSION).replace(/^v/i, '').trim() || CURRENT_APP_VERSION;
			const assets = Array.isArray(data.assets) ? data.assets : [];
			const platformAsset = process.platform === 'win32'
				? assets.find(a => /\.exe$/i.test(a.name ?? ''))
				: assets.find(a => /\.(deb|tar\.gz|rpm)$/i.test(a.name ?? ''));
			return {
				currentVersion: CURRENT_APP_VERSION,
				latestVersion: latest,
				updateAvailable: compareSemver(latest, CURRENT_APP_VERSION) > 0,
				releaseUrl: data.html_url || RELEASES_PAGE_URL,
				downloadUrl: platformAsset?.browser_download_url || data.html_url || RELEASES_PAGE_URL,
				releaseNotes: typeof data.body === 'string' ? data.body.slice(0, 600) : undefined,
			};
		} catch (err) {
			return {
				currentVersion: CURRENT_APP_VERSION,
				latestVersion: CURRENT_APP_VERSION,
				updateAvailable: false,
				releaseUrl: RELEASES_PAGE_URL,
				error: `Unable to reach GitHub Releases (${err instanceof Error ? err.message : 'offline'}).`,
			};
		}
	}
}

function compareSemver(a: string, b: string): number {
	const pa = a.split('.').map(n => parseInt(n, 10) || 0);
	const pb = b.split('.').map(n => parseInt(n, 10) || 0);
	for (let i = 0; i < 3; i++) {
		if ((pa[i] ?? 0) !== (pb[i] ?? 0)) {
			return (pa[i] ?? 0) - (pb[i] ?? 0);
		}
	}
	return 0;
}
