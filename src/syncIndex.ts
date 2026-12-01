import { SHA256 } from 'crypto-js';
import type { TFile, Vault } from 'obsidian';
import { get } from 'svelte/store';
import type { AnnotationFile } from './models';
import { settingsStore } from './settings';

// Bump when parser, renderer or frontmatter changes require existing notes to be regenerated.
// UI-only plugin releases keep the same format version.
const SYNC_FORMAT_VERSION = 1;
const LEGACY_INDEX_VERSIONS: Record<number, string[]> = {
	1: ['3.4.3', '3.5.1']
};

type Stamp = {
	revision: string;
	checked: number;
	included: boolean;
	path?: string;
	mtime?: number;
	eligibilityOnly?: boolean;
};

/** Optional local optimization. Only a successful sync may publish the next index. */
export class SyncIndex {
	readonly unchanged = new Set<string>();
	private revisions = new Map<string, string>();
	private next = new Map<string, Stamp>();
	private previous = new Map<string, Stamp>();
	private files: Map<string, TFile>;

	private constructor(
		private vault: Vault,
		private path: string,
		private key: string,
		files: AnnotationFile[]
	) {
		this.files = new Map(files.map((f) => [String(f.bookId), f.file]));
	}

	static async open(
		vault: Vault,
		dir: string | undefined,
		_pluginVersion: string | undefined,
		files: AnnotationFile[],
		force: boolean
	): Promise<SyncIndex | undefined> {
		const s = get(settingsStore);
		if (!dir || s.syncScope !== 'reading') return;
		const settingsKey = (format: number | string, newline: string, legacy = false) => SHA256(
			JSON.stringify([
				format,
				s.userVid,
				s.wereadApiKey,
				s.cookies.find((c) => c.name === 'wr_vid')?.value,
				s.noteLocation,
				s.activeThemeId,
				s.themes.map((theme) =>
					theme.isBuiltIn
						? { ...theme, template: theme.template.replace(/\r?\n/g, newline) }
						: theme
				),
				s.template,
				s.trimBlocks,
				s.removeParens,
				s.removeParensWhitelist,
				s.convertTags,
				s.filterInlineImages,
				s.showEmptyChapterTitleToggle,
				s.saveReadingInfoToggle,
				s.syncPopularHighlightsToggle,
				...(legacy ? [s.popularHighlightsCacheTtl] : []),
				s.fileNameType,
				s.subFolderType
			])
		).toString();
		const key = settingsKey(SYNC_FORMAT_VERSION, '\n');
		const index = new SyncIndex(vault, dir + '/sync-index-v1.json', key, files);
		if (!force) {
			try {
				if (await vault.adapter.exists(index.path)) {
					const data = JSON.parse(await vault.adapter.read(index.path));
					// Only migrate releases known to produce this format, including Windows CRLF keys.
					if (
						data.key === key ||
						(SYNC_FORMAT_VERSION === 1 && data.key === settingsKey(1, '\n', true)) ||
						(LEGACY_INDEX_VERSIONS[SYNC_FORMAT_VERSION] ?? []).some(
							(version) =>
								data.key === settingsKey(version, '\n', true) ||
								data.key === settingsKey(version, '\r\n', true)
						)
					)
						index.previous = new Map(data.books);
				}
			} catch {
				/* A missing or corrupt index must not prevent a full sync. */
			}
		}
		return index;
	}

	lookup(id: string, revision: string): boolean | undefined {
		const entry = this.previous.get(id);
		if (
			!entry ||
			entry.revision !== revision ||
			typeof entry.included !== 'boolean' ||
			!Number.isFinite(entry.checked) ||
			Date.now() < entry.checked
		)
			return;
		if (entry.eligibilityOnly === true && entry.included) {
			// Previously filtered out: eligibility is known, content was never synced.
			this.revisions.set(id, revision);
			return true;
		}
		if (entry.included) {
			const file = this.files.get(id);
			if (
				!file ||
				file.path !== entry.path ||
				!Number.isFinite(entry.mtime) ||
				file.stat.mtime !== entry.mtime
			)
				return;
			this.unchanged.add(id);
		}
		this.next.set(id, entry);
		return entry.included;
	}

	checked(id: string, revision: string, included: boolean): void {
		if (included) this.revisions.set(id, revision);
		else this.next.set(id, { revision, included, checked: Date.now() });
	}

	excluded(id: string): void {
		const revision = this.revisions.get(id);
		if (revision)
			this.next.set(id, {
				revision,
				included: true,
				eligibilityOnly: true,
				checked: Date.now()
			});
	}

	saved(id: string, path?: string): void {
		const previous = this.unchanged.has(id) ? this.previous.get(id) : undefined;
		const revision = this.revisions.get(id) ?? previous?.revision;
		if (!revision || !path) return;
		const file = this.vault.getAbstractFileByPath(path) as TFile | null;
		if (file?.stat)
			this.next.set(id, {
				revision,
				included: true,
				checked: previous?.checked ?? Date.now(),
				path,
				mtime: file.stat.mtime
			});
	}

	contentKey(id: string): string | undefined {
		// Parsed personal data is reusable only for the same account, output settings and revision.
		const revision = this.revisions.get(id) ?? this.next.get(id)?.revision;
		return revision ? `${this.key}:${revision}` : undefined;
	}

	unchangedMtime(id: string): number | undefined {
		return this.unchanged.has(id) ? this.previous.get(id)?.mtime : undefined;
	}

	async persist(): Promise<void> {
		try {
			await this.vault.adapter.write(
				this.path,
				JSON.stringify({ key: this.key, books: Array.from(this.next) })
			);
		} catch {
			console.warn('[weread] 无法保存增量索引，下次可能重新核对');
		}
	}
}
