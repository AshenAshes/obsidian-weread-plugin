import { SyncIndex } from './syncIndex';
import ApiRouter from './api-router';
import FileManager from './fileManager';
import PopularHighlightsCacheManager from './popularHighlightsCache';
import {
	Metadata,
	Notebook,
	AnnotationFile,
	BookProgressResponse,
	SyncedNote,
	SyncLogEntry,
	PopularChapterHighlight,
	PopularHighlight,
	PopularHighlightCache,
	PersonalNotebook
} from './models';
import {
	parseHighlights,
	parseChapterHighlightReview,
	parseChapterReviews,
	parseDailyNoteReferences,
	parseReviews,
	parseChapterResp,
	parseArticleHighlightReview
} from './parser/parseResponse';
import { settingsStore } from './settings';
import { get } from 'svelte/store';
import { Notice, Vault } from 'obsidian';
import { createSyncFilterContext, evaluateMetadataSyncFilter } from './syncFilter';
import { getBookCatalog } from './bookCatalog';

const POPULAR_REFRESH_LIMIT = 3;
type PopularSyncTask = { cache: PopularHighlightCache | null; due: boolean; refresh: boolean };

export default class SyncNotebooks {
	private fileManager: FileManager;
	private apiManager: ApiRouter;
	private cacheManager: PopularHighlightsCacheManager;
	private failedPopularAttempts = new Map<string, number>();

	constructor(fileManager: FileManager, apiManager: ApiRouter, private vault: Vault, private pluginDir?: string, private pluginVersion?: string) {
		this.fileManager = fileManager;
		this.apiManager = apiManager;
		this.cacheManager = new PopularHighlightsCacheManager(vault);
	}

	async syncNotebook(noteFile: AnnotationFile) {
		const metaDataArr: Metadata[] = await this.getALlMetadata();
		const currentBookMeta = metaDataArr.find((metaData) => metaData.bookId === noteFile.bookId);
		noteFile.new = true;
		if (currentBookMeta) {
			currentBookMeta.file = noteFile;
			await this.syncSingleBook(currentBookMeta);
			new Notice(`当前笔记 《${currentBookMeta.title}》 同步成功!`);
		} else {
			new Notice(`当前笔记元数据缺少，同步失败!`);
		}
	}

	async syncBookById(bookId: string) {
		const metaDataArr: Metadata[] = await this.getALlMetadata();
		const localFiles: AnnotationFile[] = await this.fileManager.getNotebookFiles();
		const duplicateBookSet = this.getDuplicateBooks(metaDataArr);
		const currentBookMeta = metaDataArr.find((metaData) => metaData.bookId === bookId);

		if (!currentBookMeta) {
			new Notice('未在远程书架中找到该书籍');
			return;
		}

		currentBookMeta.file = await this.getLocalNotebookFile(currentBookMeta, localFiles, true);
		if (duplicateBookSet.has(currentBookMeta.title)) {
			currentBookMeta.duplicate = true;
		}

		await this.syncSingleBook(currentBookMeta);
		new Notice(`《${currentBookMeta.title}》已同步到本地`);
	}
	async syncNotebooks(
		force = false,
		journalDate: string,
		signal?: { cancelled: boolean },
        publishCatalog?: (books: Metadata[]) => void
	): Promise<number> {
		const syncStartTime = new Date().getTime();
        const localFiles = await this.fileManager.getNotebookFiles();
        const index = await SyncIndex.open(this.vault, this.pluginDir, this.pluginVersion, localFiles, force);
        const metaDataArr = await getBookCatalog(this.apiManager, signal, index);
        if (!signal?.cancelled) publishCatalog?.(metaDataArr.map(meta => ({ ...meta })));
        const allowed = this.filterMetasByCurrentSettings(metaDataArr, true);
		const allowedIds = new Set(allowed.map((meta) => meta.bookId));
		for (const meta of metaDataArr) if (!allowedIds.has(meta.bookId)) index?.excluded(meta.bookId);
		const personalBooks = await this.filterNoteMetas(allowed, localFiles, index, metaDataArr);
		const personalIds = new Set(personalBooks.map((meta) => meta.bookId));
		const popularTasks = signal?.cancelled
			? new Map<string, PopularSyncTask>()
			: await this.planPopularSync(allowed);
		const deferredPopular = [...popularTasks.values()].filter((task) => task.due && !task.refresh).length;
		const filesById = new Map(localFiles.map((file) => [String(file.bookId), file]));
		const filterMetaArr = [...personalBooks];
		for (const meta of allowed) {
			if (!personalIds.has(meta.bookId) && popularTasks.get(meta.bookId)?.refresh) {
				meta.file = filesById.get(meta.bookId);
				filterMetaArr.push(meta);
			}
		}
		// If a local note has no usable cache, wait for its refresh slot before replacing it.
		const work = filterMetaArr.filter((meta) => {
			const task = popularTasks.get(meta.bookId);
			return !meta.file || !task || task.cache || task.refresh;
		});
        let syncedNotebooks = 0;
		let failedNotebooks = 0;
		let popularRefreshed = 0;
		let popularFailures = 0;
		const total = work.length;
		const progressNotice = new Notice('', 0);
		const syncedNotes: SyncedNote[] = [];
		let lastError: string | undefined;

		// 一次性建好固定尺寸骨架，后续只更新内容，不触发 reflow
		const frag = document.createDocumentFragment();
		const container = frag.createDiv({ cls: 'weread-notice-progress' });
		const headerEl = container.createDiv({ cls: 'weread-notice-progress-header' });
		const barTrack = container.createDiv({ cls: 'weread-notice-progress-track' });
		const barFill = barTrack.createDiv({ cls: 'weread-notice-progress-fill' });
		const titleEl = container.createDiv({ cls: 'weread-notice-progress-title' });
		progressNotice.setMessage(frag);

		const updateProgress = (current: number, currentTitle?: string) => {
			const pct = total > 0 ? Math.round((current / total) * 100) : 0;
			headerEl.setText(`📚 微信读书同步中 · ${current}/${total} 本 (${pct}%)`);
			barFill.style.width = `${pct}%`;
			titleEl.setText(currentTitle ? `正在同步：${currentTitle}` : '');
		};

		updateProgress(0, work[0]?.title);

		try {
			for (let i = 0; i < work.length; i++) {
				if (signal?.cancelled) break;
				const meta = work[i];
				const next = work[i + 1];
				// 提前显示下一本书名，让用户感知当前在处理哪本
				updateProgress(i, meta.title);
				try {
					const result = await this.syncBookContent(meta, popularTasks.get(meta.bookId), index, signal);
					if (!result) break;
					const { savedFilePath } = result;
					if (result.popularRefreshed) popularRefreshed++;
					if (result.popularError) {
						popularFailures++;
						lastError = result.popularError;
					}

                    // Track synced note for the log
					if (savedFilePath) {
						syncedNotebooks++;
						syncedNotes.push({
							bookId: meta.bookId,
							title: meta.title,
							filePath: savedFilePath
						});
					}
				} catch (e) {
					failedNotebooks++;
					lastError = e instanceof Error ? e.message : String(e);
					console.error(`[weread plugin] 同步书籍 ${meta.title} 失败`, e);
				}
				updateProgress(i + 1, next?.title);
			}
		} catch (e) {
			progressNotice.hide();
			throw e;
		}

		const wasCancelled = signal?.cancelled ?? false;
		if (!wasCancelled) {
			try {
				await this.saveToJounal(journalDate, metaDataArr);
			} catch (e) {
				lastError = `Daily Note 更新失败：${e instanceof Error ? e.message : String(e)}`;
				new Notice(lastError);
			}
		}
		if (!wasCancelled || total > 0) await index?.persist();
        const syncEndTime = new Date().getTime();
		const syncTimeInMilliseconds = syncEndTime - syncStartTime;
		const syncTimeInSeconds = syncTimeInMilliseconds / 1000;

		// Record sync log
		const syncLog: SyncLogEntry = {
			id: `sync-${syncStartTime}`,
			timestamp: syncStartTime,
			totalBooks: metaDataArr.length,
			syncedBooks: syncedNotebooks,
			skippedBooks: metaDataArr.length - syncedNotebooks,
			duration: syncTimeInSeconds,
			notes: syncedNotes,
			success: !lastError && !wasCancelled,
			errorMessage: lastError
		};
		settingsStore.actions.addSyncLog(syncLog);

		// 复用进度 notice 的 DOM 骨架，切换为完成状态，10 秒后关闭
		const icon = wasCancelled ? '🚫' : '✅';
		const verb = wasCancelled ? '已取消，已更新' : '完成！更新';
		headerEl.setText(`${icon} 同步${verb} ${syncedNotebooks} 本书`);
		barFill.style.width = '100%';
		if (wasCancelled) barFill.style.background = 'var(--text-muted)';
		const summaryParts = [
			`📚 候选书籍 ${metaDataArr.length} 本 · 本次处理 ${total} 本`,
			popularRefreshed > 0 ? `刷新热门划线 ${popularRefreshed} 本` : '',
			popularFailures > 0 ? `热门划线刷新失败 ${popularFailures} 本` : '',
			deferredPopular > 0 ? `待刷新热门划线 ${deferredPopular} 本` : '',
			failedNotebooks > 0 ? `⚠️ ${failedNotebooks} 本同步失败` : '',
			failedNotebooks > 0 ? lastError : '',
			`⏱ 耗时 ${syncTimeInSeconds.toFixed(1)} 秒`
		].filter(Boolean);
		titleEl.setText(summaryParts.join(' · '));
		setTimeout(() => progressNotice.hide(), 5000);
		return syncedNotebooks;
	}

	public async syncNotesToJounal(journalDate: string) {
		const metaDataArr = await this.getALlMetadata();
		await this.saveToJounal(journalDate, metaDataArr);
	}

	private async planPopularSync(books: Metadata[]): Promise<Map<string, PopularSyncTask>> {
		const { syncPopularHighlightsToggle, wereadApiKey } = get(settingsStore);
		if (!syncPopularHighlightsToggle || !wereadApiKey) return new Map();
		const tasks = new Map<string, PopularSyncTask>(
			await Promise.all(
				books.map(async ({ bookId }) => {
					const cache = await this.cacheManager.get(bookId);
					const due = !cache || this.cacheManager.isCacheExpired(cache);
					return [bookId, { cache, due, refresh: false }] as const;
				})
			)
		);
		const priority = (id: string, task: PopularSyncTask) =>
			Math.max(task.cache?.cachedAt ?? 0, this.failedPopularAttempts.get(id) ?? 0);
		const due = [...tasks].filter(([, task]) => task.due);
		due.sort(([leftId, left], [rightId, right]) => priority(leftId, left) - priority(rightId, right));
		for (const [, task] of due.slice(0, POPULAR_REFRESH_LIMIT)) task.refresh = true;
		return tasks;
	}

	private async syncSingleBook(meta: Metadata): Promise<void> {
		const tasks = await this.planPopularSync([meta]);
		const result = await this.syncBookContent(meta, tasks.get(meta.bookId));
		if (result?.popularError) new Notice(result.popularError);
	}

	private async syncBookContent(
		meta: Metadata,
		task?: PopularSyncTask,
		index?: SyncIndex,
		signal?: { cancelled: boolean }
	): Promise<{ savedFilePath: string | null; popularRefreshed: boolean; popularError?: string } | undefined> {
		const { bookId } = meta;
		const expectedMtime = index?.unchangedMtime(bookId);
		const key = index?.contentKey(bookId);
		const snapshot = task?.cache?.personal;
		const canReusePersonal =
			expectedMtime !== undefined &&
			key &&
			snapshot?.key === key &&
			snapshot.notebook?.metaData?.bookId === bookId &&
			Array.isArray(snapshot.notebook.chapters) &&
			Array.isArray(snapshot.notebook.chapterHighlights) &&
			snapshot.notebook.bookReview;
		const personal = canReusePersonal
			? { ...snapshot.notebook, metaData: { ...snapshot.notebook.metaData, file: meta.file } }
			: await this.convertToNotebook(meta);
		if (signal?.cancelled) return;

		let cache = task?.cache ?? null;
		let popularRefreshed = false;
		let popularError: string | undefined;
		if (task?.refresh) {
			try {
				cache = await this.fetchPopularHighlights(bookId, personal.chapters);
				popularRefreshed = true;
				this.failedPopularAttempts.delete(bookId);
			} catch (error) {
				this.failedPopularAttempts.set(bookId, Date.now());
				popularError = `《${meta.title}》热门划线刷新失败，已保留已有内容`;
				console.warn('[weread plugin] 热门划线刷新失败', error);
				if (!cache && meta.file) throw new Error(popularError);
			}
		}
		if (signal?.cancelled) return;
		if (expectedMtime !== undefined && popularError) {
			return { savedFilePath: null, popularRefreshed, popularError };
		}
		const notebook = cache
			? this.withPopularHighlights(personal, cache)
			: { ...personal, popularHighlights: [] };
		const savedFilePath = await this.saveNotebook(notebook, expectedMtime);
		index?.saved(bookId, savedFilePath ?? meta.file?.file.path);

		if (task && (popularRefreshed || key)) {
			// Keep the rendered reading information, without persisting the raw device response.
			const { file, progressResponse, ...metaData } = personal.metaData;
			const next = cache ?? {
				bookId,
				items: [],
				chapters: [],
				cachedAt: 0,
				ttl: get(settingsStore).popularHighlightsCacheTtl ?? 7
			};
			try {
				await this.cacheManager.set({
					...next,
					personal: key ? { key, notebook: { ...personal, metaData } } : undefined
				});
			} catch (error) {
				popularError = `《${meta.title}》热门划线缓存保存失败`;
				popularRefreshed = false;
				console.warn('[weread plugin] 热门划线缓存保存失败', error);
			}
		}
		return { savedFilePath, popularRefreshed, popularError };
	}

	private async convertToNotebook(metaData: Metadata): Promise<PersonalNotebook> {
		const bookDetail = await this.apiManager.getBook(metaData.bookId);
		if (!bookDetail) throw new Error(`获取《${metaData.title}》详情失败，已保留本地文件`);
		if (bookDetail) {
			metaData.category = bookDetail.category;
			metaData.publisher = bookDetail.publisher;
			metaData.isbn = bookDetail.isbn;
			metaData.intro = bookDetail.intro;
			metaData.totalWords = bookDetail.totalWords;
			metaData.rating = `${bookDetail.newRating / 10}%`;
		}
		const progress: BookProgressResponse = metaData.progressResponse ?? (metaData.finishReading !== undefined
            ? await this.apiManager.getReadingProgress(metaData.bookId)
            : await this.apiManager.getProgress(metaData.bookId));
		if (!progress?.book) throw new Error(`获取《${metaData.title}》阅读进度失败，已保留本地文件`);
		if (progress && progress.book) {
			metaData.readInfo = {
				readingProgress: progress.book.progress,
				readingTime: progress.book.readingTime,
				readingBookDate: progress.book.startReadingTime,
				finishedDate: progress.book.finishTime
			};
		}

		const highlightResp = await this.apiManager.getNotebookHighlights(metaData.bookId, metaData.bookType === 3);
		const reviewResp = await this.apiManager.getNotebookReviews(metaData.bookId, metaData.bookType === 3);
		const chapterResp = await this.apiManager.getChapters(metaData.bookId, metaData.bookType === 3);
		if (reviewResp?.hasMore === 1) throw new Error(`《${metaData.title}》书评列表不完整，已保留本地文件`);

		// 处理 V1 API 返回 undefined 的情况（如 Cookie 无效）
		if (!Array.isArray(highlightResp?.updated) || !Array.isArray(reviewResp?.reviews) || !chapterResp) {
			console.warn(`[weread plugin] 获取书籍数据失败: ${metaData.title}, bookType=${metaData.bookType}`);
			if (metaData.bookType === 3) {
				throw new Error(`公众号"${metaData.title}"数据获取失败，请检查 Cookie 是否有效（需扫码登录）`);
			}
			throw new Error(`书籍"${metaData.title}"数据获取失败`);
		}

		const highlights = parseHighlights(highlightResp, reviewResp);
		const reviews = parseReviews(reviewResp);
		const chapters = parseChapterResp(chapterResp, highlightResp);
		let chapterHighlightReview;
		if (metaData.bookType === 3) {
			//公众号文章
			console.log('sync 公众号：', metaData.title);
			chapterHighlightReview = parseArticleHighlightReview(chapters, highlights, reviews);
			console.log('sync 公众号 result', metaData.title, chapterHighlightReview);
		} else {
			chapterHighlightReview = parseChapterHighlightReview(chapters, highlights, reviews);
		}
		const bookReview = parseChapterReviews(reviewResp);
		return {
			metaData,
			chapterHighlights: chapterHighlightReview,
			bookReview,
			chapters: chapters.map((chapter) => ({
				bookId: metaData.bookId,
				chapterUid: chapter.chapterUid ?? 0,
				chapterIdx: chapter.chapterIdx ?? 0,
				title: chapter.title
			}))
		};
	}

	private withPopularHighlights(notebook: PersonalNotebook, cache: PopularHighlightCache): Notebook {
		const popularHighlights = this.groupPopularByChapter(cache.items, cache.chapters);
		const popularByChapter = new Map(
			popularHighlights.map((chapter) => [chapter.chapterUid, chapter.highlights])
		);
		const chapterHighlightReview = notebook.chapterHighlights.map((chapter) => ({
			...chapter,
			highlights: chapter.highlights?.map((highlight) => ({ ...highlight }))
		}));
		for (const chapter of chapterHighlightReview) {
			const chapterPopular = popularByChapter.get(chapter.chapterUid ?? 0) ?? [];
			if (chapterPopular.length === 0) continue;

			const existingHighlights = chapter.highlights ?? [];
			const userRangeSet = new Set(existingHighlights.map((h) => h.range));

			// 已有划线与热门重叠：标记为热门并加人数，同时标记为用户划线
			for (const h of existingHighlights) {
				const match = chapterPopular.find((p) => p.range === h.range);
				if (match) {
					h.isPopular = true;
					h.popularCount = match.totalCount;
				}
				h.isUserHighlight = true;
			}

			// 热门划线中用户未标注的：追加为新 Highlight
			for (const p of chapterPopular) {
				if (userRangeSet.has(p.range)) continue;
				existingHighlights.push({
					bookmarkId: p.bookmarkId?.replace(/[_~]/g, '-'),
					created: 0,
					createTime: '',
					chapterUid: chapter.chapterUid ?? 0,
					chapterIdx: chapter.chapterIdx ?? 0,
					chapterTitle: chapter.chapterTitle,
					markText: p.markText,
					style: 0,
					colorStyle: 0,
					range: p.range,
					isPopular: true,
					popularCount: p.totalCount,
					isUserHighlight: false
				});
			}

			// 按 range 起始位置重新排序
			chapter.highlights = existingHighlights.sort((a, b) => {
				return (parseInt(a.range.split('-')[0]) || 0) - (parseInt(b.range.split('-')[0]) || 0);
			});
		}
		return {
			...notebook,
			chapterHighlights: chapterHighlightReview,
			popularHighlights
		};
	}

	private async fetchPopularHighlights(
		bookId: string,
		chapters: PopularHighlightCache['chapters']
	): Promise<PopularHighlightCache> {
		const chapterUids = [...new Set(chapters.map((c) => c.chapterUid))];
		const popularByChapter = await this.apiManager.getBestBookmarksBatch(bookId, chapterUids, 5);
		if (chapterUids.some((uid) => !popularByChapter.has(uid))) {
			throw new Error('部分章节的热门划线获取失败，已保留上次结果');
		}

		const items: PopularHighlight[] = [];
		const chapterMap = new Map(chapters.map((c) => [c.chapterUid, c]));

		for (const [chapterUid, highlights] of popularByChapter) {
			const chapterInfo = chapterMap.get(chapterUid);
			for (const h of highlights) {
				items.push({
					bookmarkId: h.bookmarkId?.replace(/[_~]/g, '-'),
					chapterUid,
					chapterTitle: chapterInfo?.title ?? '',
					range: h.range,
					markText: h.markText,
					totalCount: h.totalCount
				});
			}
		}

		return { bookId, items, chapters, cachedAt: Date.now(), ttl: get(settingsStore).popularHighlightsCacheTtl ?? 7 };
	}

	/**
	 * 按章节分组热门划线
	 */
	private groupPopularByChapter(
		items: PopularHighlight[],
		chapters: { bookId?: string; chapterUid: number; chapterIdx: number; title: string }[]
	): PopularChapterHighlight[] {
		const chapterMap = new Map(chapters.map((c) => [c.chapterUid, c]));
		const grouped = new Map<number, PopularChapterHighlight>();

		for (const item of items) {
			// Normalize bookmarkId: replace _/~ with - for Obsidian block reference compatibility
			if (!grouped.has(item.chapterUid)) {
				const chapterInfo = chapterMap.get(item.chapterUid);
				grouped.set(item.chapterUid, {
					chapterUid: item.chapterUid,
					chapterIdx: chapterInfo?.chapterIdx ?? 0,
					chapterTitle: chapterInfo?.title ?? item.chapterTitle,
					highlights: []
				});
			}
			grouped.get(item.chapterUid).highlights.push({
				...item, bookmarkId: item.bookmarkId?.replace(/[_~]/g, '-')
			});
		}

		return Array.from(grouped.values());
	}

	private async filterNoteMetas(allowed: Metadata[], localFiles: AnnotationFile[], index: SyncIndex | undefined, catalog: Metadata[]): Promise<Metadata[]> {
		const duplicateBookSet = this.getDuplicateBooks(catalog);
        const filterMetaArr: Metadata[] = [];
        for (const metaData of allowed) {
            if (index?.unchanged.has(metaData.bookId)) continue;
			const localNotebookFile = await this.getLocalNotebookFile(metaData, localFiles);
			if (localNotebookFile && !localNotebookFile.new) {
				continue;
			}
			metaData.file = localNotebookFile;
			if (duplicateBookSet.has(metaData.title)) {
				metaData.duplicate = true;
			}
			filterMetaArr.push(metaData);
		}
		return filterMetaArr;
	}

	private filterMetasByCurrentSettings(metaDataArr: Metadata[], logSkipped = false): Metadata[] {
		const settings = get(settingsStore);
		const filterContext = createSyncFilterContext(settings);
		return metaDataArr.filter((metaData) => {
			const syncFilter = evaluateMetadataSyncFilter(metaData, filterContext);
			if (syncFilter.includedByCurrentSettings) {
				return true;
			}
			if (logSkipped) {
				console.debug(
					`[weread plugin] skip book ${
						metaData.title
					}, reasons: ${syncFilter.reasonLabels.join(', ')}`
				);
			}
			return false;
		});
	}

	public async getBookshelfCatalog(): Promise<Metadata[]> {
        const local = await this.fileManager.getNotebookFiles();
        const index = await SyncIndex.open(this.vault, this.pluginDir, this.pluginVersion, local, false);
        // A view may consume checkpoints, but must never acknowledge a notebook write.
        return getBookCatalog(this.apiManager, undefined, index);
    }

    private async getALlMetadata() {
        return this.getBookshelfCatalog();
	}

	private async saveToJounal(journalDate: string, metaDataArr: Metadata[]) {
		if (!get(settingsStore).dailyNotesToggle) return;
		const metaDataArrInDate = this.filterMetasByCurrentSettings(metaDataArr).filter(
			(meta) => meta.lastReadDate === journalDate
		);

		const notebooksInDate = [];
		for (const meta of metaDataArrInDate) {
			const notebook = await this.convertToNotebook(meta);
			notebooksInDate.push(notebook);
		}

		if (get(settingsStore).dailyNotesToggle) {
			const dailyNoteRefereneces = parseDailyNoteReferences(notebooksInDate);
			const dailyNotePath = this.fileManager.getDailyNotePath(window.moment());
			console.log(
				'get daily note path',
				dailyNotePath,
				' size:',
				dailyNoteRefereneces.length
			);
			await this.fileManager.saveDailyNotes(dailyNotePath, dailyNoteRefereneces);
		}
	}

	private getDuplicateBooks(metaDatas: Metadata[]): Set<string> {
		const bookArr = metaDatas.map((metaData) => metaData.title);
		const uniqueElements = new Set(bookArr);
		const filteredElements = bookArr.filter((item) => {
			if (uniqueElements.has(item)) {
				uniqueElements.delete(item);
			} else {
				return item;
			}
		});
		return new Set(filteredElements);
	}

	async getLocalNotebookFile(
		notebookMeta: Metadata,
		localFiles: AnnotationFile[],
		force = false
	): Promise<AnnotationFile> {
		const localFile = localFiles.find((file) => file.bookId === notebookMeta.bookId) || null;
		if (localFile) {
			// The incremental filter already removed verified unchanged books.
			localFile.new = true;
			return localFile;
		}
		return null;
	}

	private async saveNotebook(notebook: Notebook, expectedMtime?: number): Promise<string | null> {
		return this.fileManager.saveNotebook(notebook, expectedMtime);
	}
}
