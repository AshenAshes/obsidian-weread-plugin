import type { WereadBookSelection } from './wereadLibrary';
import { WereadPanel, type WereadNavigate } from './wereadPanel';
import {
	App,
	ItemView,
	Modal,
	Notice,
	Platform,
	WorkspaceLeaf,
	moment,
	setIcon,
	Menu
} from 'obsidian';
import WereadPlugin from '../../main';
import WereadBookshelfService, { getBookshelfCategory } from '../bookshelf';
import type { BookshelfBook } from '../models';
import { SyncLogModal } from './syncLogModal';
import { settingsStore } from '../settings';
import { get } from 'svelte/store';
import { formatBookTitle } from '../utils/sanitizeTitle';
import { renderBatches } from './renderBatches';

// 计算相对时间（中文显示）
function getRelativeTimeInChinese(timestamp: number): string {
	const now = Date.now();
	const diff = now - timestamp;
	const seconds = Math.floor(diff / 1000);
	const minutes = Math.floor(seconds / 60);
	const hours = Math.floor(minutes / 60);
	const days = Math.floor(hours / 24);

	if (seconds < 60) {
		return '刚刚';
	} else if (minutes < 60) {
		return `${minutes}分钟前`;
	} else if (hours < 24) {
		return `${hours}小时前`;
	} else if (days < 30) {
		return `${days}天前`;
	} else {
		return `${Math.floor(days / 30)}月前`;
	}
}

export const WEREAD_BOOKSHELF_VIEW_ID = 'weread-bookshelf-view';

type CategoryFilter = 'all' | 'book' | 'article';
type SyncStatusFilter = 'all' | 'remoteOnly' | 'synced' | 'localOnly';
type ReadingStatusFilter = 'all' | 'reading' | 'finished';
type BookshelfSort = 'recent' | 'title';
type BookshelfViewMode = 'list' | 'cover';
const UNKNOWN_YEAR_LABEL = '未知年份';
const BOOKSHELF_BATCH_SIZE = 60;

class ConfirmDeleteModal extends Modal {
	constructor(app: App, private titleText: string, private onConfirm: () => Promise<void>) {
		super(app);
	}

	onOpen() {
		this.modalEl.addClass('weread-modal');
		const { contentEl } = this;
		contentEl.empty();
		contentEl.createEl('h3', { text: '删除本地文件' });
		contentEl.createEl('p', { text: `确认删除《${this.titleText}》的本地文件吗？` });
		const actionRow = contentEl.createDiv({ cls: 'weread-bookshelf-modal-actions' });
		actionRow.createEl('button', { text: '取消' }).onclick = () => this.close();
		actionRow.createEl('button', { text: '删除', cls: 'mod-warning' }).onclick = async () => {
			await this.onConfirm();
			this.close();
		};
	}

	onClose() {
		this.contentEl.empty();
	}
}

export class WereadBookshelfPanel extends WereadPanel {
	private loadGeneration = 0;
	private disposeBatch?: () => void;
	private localSnapshot = false;
	private refreshStatusEl: HTMLElement;
	private shelfBooks: BookshelfBook[] = [];
	private searchKeyword = '';
	private categoryFilter: CategoryFilter = 'all';
	private genreFilter = 'all';
	private genreSelect?: HTMLSelectElement;
	private syncStatusFilter: SyncStatusFilter =
		get(settingsStore).bookshelfDefaultSyncStatusFilter;
	private readingStatusFilter: ReadingStatusFilter = 'all';
	private sortMode: BookshelfSort = 'recent';
	private viewMode: BookshelfViewMode = get(settingsStore).bookshelfViewMode;
	private groupByYear = true;
	private loading = false;
	private emptyStateEl: HTMLElement;
	private summaryEl: HTMLElement;
	private gridEl: HTMLElement;
	private settingsUnsubscribe: (() => void) | null = null;
	private previousCookieValid = false;
	private previousApiKey: string | undefined;

	constructor(
		contentEl: HTMLElement,
		private plugin: WereadPlugin,
		private bookshelfService: WereadBookshelfService,
        private navigate: WereadNavigate,
        private showDetail: (selection: WereadBookSelection) => Promise<void>
	) {
		super(contentEl, plugin.app);
		const settings = get(settingsStore);
		this.previousCookieValid = settings.isCookieValid;
		this.previousApiKey = settings.wereadApiKey;
	}

	getViewType(): string {
		return WEREAD_BOOKSHELF_VIEW_ID;
	}

	getDisplayText(): string {
		return '微信读书书架';
	}

	getIcon(): string {
		return 'library';
	}

	onMoreOptionsMenu(menu: Menu) {
		menu.addItem((item) =>
			item
				.setTitle('刷新书架')
				.setIcon('refresh-ccw')
				.onClick(() => {
					this.loadBookshelf();
				})
		);
		menu.addSeparator();
	}

	async onOpen() {
		this.contentEl.empty();
		this.contentEl.addClass('weread-bookshelf-view');

		// const header = this.contentEl.createDiv({ cls: 'weread-bookshelf-header' });
		// const headerTitle = header.createDiv({ cls: 'weread-bookshelf-header-title' });
		// headerTitle.createEl('h2', { text: '📚 微信读书书架' });
		// headerTitle.createEl('p', {
		// 	cls: 'weread-bookshelf-header-subtitle',
		// 	text: '读万卷书，行万里路'
		// });

		const toolbar = this.contentEl.createDiv({ cls: 'weread-bookshelf-toolbar' });
		const toolbarFilters = toolbar.createDiv({ cls: 'weread-bookshelf-toolbar-filters' });
		const searchInput = toolbarFilters.createEl('input', {
			type: 'search',
			cls: 'weread-bookshelf-search',
			attr: { 'aria-label': '搜索书名或作者' }
		});
		searchInput.placeholder = '搜索书名或作者';
		searchInput.addEventListener('input', () => {
			this.searchKeyword = searchInput.value.trim().toLowerCase();
			this.renderBooks();
		});

		// 筛选按钮（窄屏时显示）
		const filterToggle = toolbarFilters.createEl('button', {
			cls: 'weread-bookshelf-filter-toggle',
			attr: { 'aria-label': '显示筛选选项' }
		});
		filterToggle.textContent = '筛选';
		setIcon(filterToggle, 'chevron-down');

		// 筛选下拉菜单容器（包含3个select）
		const filterDropdowns = toolbarFilters.createDiv({
			cls: 'weread-bookshelf-filter-dropdowns'
		});

		const saveArticleToggle = get(settingsStore).saveArticleToggle;
		this.genreSelect = filterDropdowns.createEl('select', {
			cls: 'dropdown weread-bookshelf-genre-filter',
			attr: { 'aria-label': '筛选书籍分类' }
		});
		this.genreSelect.onchange = () => {
			this.genreFilter = this.genreSelect!.value;
			this.renderBooks();
		};

		// 只有开启公众号同步时才显示类型筛选下拉框
		if (saveArticleToggle) {
			const categorySelect = filterDropdowns.createEl('select', {
				cls: 'dropdown',
				attr: { 'aria-label': '筛选书籍类型' }
			});
			[
				['all', '全部类型'],
				['book', '图书'],
				['article', '公众号']
			].forEach(([value, label]) => {
				categorySelect.createEl('option', { value, text: label });
			});
			categorySelect.onchange = () => {
				this.categoryFilter = categorySelect.value as CategoryFilter;
				this.renderBooks();
			};
		} else {
			// 关闭公众号同步时，自动过滤掉公众号，只显示图书
			this.categoryFilter = 'book';
		}

		const syncStatusSelect = filterDropdowns.createEl('select', {
			cls: 'dropdown',
			attr: { 'aria-label': '筛选同步状态' }
		});
		[
			['all', '全部状态', ''],
			['remoteOnly', '仅远程', '只在微信读书有，本地还没同步'],
			['synced', '已同步', '本地和微信读书都有，笔记保持同步'],
			['localOnly', '仅本地', '只在本地有，微信读书已删除']
		].forEach(([value, label, description]) => {
			const option = syncStatusSelect.createEl('option', { value, text: label });
			if (description) {
				option.setAttribute('aria-description', description);
			}
			option.selected = value === this.syncStatusFilter;
		});
		syncStatusSelect.onchange = () => {
			this.syncStatusFilter = syncStatusSelect.value as SyncStatusFilter;
			this.renderBooks();
		};

		const readingStatusSelect = filterDropdowns.createEl('select', {
			cls: 'dropdown',
			attr: { 'aria-label': '筛选阅读状态' }
		});
		[
			['all', '在读+已读'],
			['reading', '在读'],
			['finished', '已读']
		].forEach(([value, label]) => {
			const option = readingStatusSelect.createEl('option', { value, text: label });
			option.selected = value === this.readingStatusFilter;
		});
		readingStatusSelect.onchange = () => {
			this.readingStatusFilter = readingStatusSelect.value as ReadingStatusFilter;
			this.renderBooks();
		};

		// 筛选按钮点击事件
		filterToggle.addEventListener('click', (event) => {
			event.stopPropagation();
			filterDropdowns.classList.toggle('is-open');
		});

		// 点击外部关闭popover
		document.addEventListener('click', (event) => {
			if (!toolbarFilters.contains(event.target as Node)) {
				filterDropdowns.classList.remove('is-open');
			}
		});

		const toolbarActions = toolbar.createDiv({ cls: 'weread-bookshelf-toolbar-actions' });
		const syncButton = toolbarActions.createEl('button', {
			cls: 'clickable-icon weread-bookshelf-icon-button weread-toolbar-icon-button mod-cta'
		});
		setIcon(syncButton, 'refresh-ccw');

		// 根据 Alt/Opt 状态切换按钮外观
		let isHovering = false;
		let previewForce = false;
		let isSyncing = false;
		const modKey = Platform.isMacOS ? 'Opt' : 'Alt';
		const updateSyncButton = (force: boolean) => {
			if (isSyncing) return;
			if (force) {
				setIcon(syncButton, 'refresh-ccw-dot');
				syncButton.addClass('mod-warning');
				syncButton.removeClass('mod-cta');
				syncButton.setAttribute('aria-label', '强制同步（重新同步所有书籍）');
			} else {
				setIcon(syncButton, 'refresh-ccw');
				syncButton.addClass('mod-cta');
				syncButton.removeClass('mod-warning');
				syncButton.setAttribute('aria-label', `同步 (按住 ${modKey} 强制同步)`);
			}
		};
		syncButton.setAttribute('aria-label', `同步 (按住 ${modKey} 强制同步)`);
		syncButton.addEventListener('mouseenter', (event) => {
			isHovering = true;
			previewForce = event.altKey;
			updateSyncButton(previewForce);
		});
		syncButton.addEventListener('mouseleave', () => {
			isHovering = false;
			updateSyncButton(false);
		});
		const updateModifierPreview = (event: KeyboardEvent) => {
			previewForce = isHovering && event.altKey;
			if (isHovering) updateSyncButton(previewForce);
		};
		const ownerDocument = syncButton.ownerDocument;
		this.registerDomEvent(ownerDocument, 'keydown', updateModifierPreview);
		this.registerDomEvent(ownerDocument, 'keyup', updateModifierPreview);
		if (ownerDocument.defaultView) {
			this.registerDomEvent(ownerDocument.defaultView, 'blur', () => {
				previewForce = false;
				updateSyncButton(false);
			});
		}
		const openWebButton = Platform.isDesktopApp
			? (() => {
					const btn = toolbarActions.createEl('button', {
						cls: 'clickable-icon weread-bookshelf-icon-button weread-toolbar-icon-button',
						attr: { 'aria-label': '网页版' }
					});
					setIcon(btn, 'globe');
					return btn;
			  })()
			: null;

		const readingStatsButton = toolbarActions.createEl('button', {
			cls: 'clickable-icon weread-bookshelf-icon-button weread-toolbar-icon-button',
			attr: { 'aria-label': '阅读统计' }
		});
		setIcon(readingStatsButton, 'bar-chart-2');
		readingStatsButton.addEventListener('click', () => {
			void this.navigate('stats');
		});

		const viewToggleButton = toolbarActions.createEl('button', {
			cls: 'clickable-icon weread-bookshelf-icon-button weread-toolbar-icon-button',
			attr: { 'aria-label': '切换视图模式' }
		});
		const updateViewToggleIcon = () => {
			if (this.viewMode === 'cover') {
				setIcon(viewToggleButton, 'layout-grid');
				viewToggleButton.setAttribute('aria-label', '封面视图（点击切换到列表视图）');
			} else {
				setIcon(viewToggleButton, 'list');
				viewToggleButton.setAttribute('aria-label', '列表视图（点击切换到封面视图）');
			}
		};
		updateViewToggleIcon();
		viewToggleButton.addEventListener('click', () => {
			this.viewMode = this.viewMode === 'list' ? 'cover' : 'list';
			settingsStore.actions.setBookshelfViewMode(this.viewMode);
			updateViewToggleIcon();
			this.renderBooks();
		});

		const syncLogButton = toolbarActions.createEl('button', {
			cls: 'clickable-icon weread-bookshelf-icon-button weread-toolbar-icon-button',
			attr: { 'aria-label': '同步日志' }
		});
		setIcon(syncLogButton, 'history');



		syncButton.onclick = async (event) => {
			if (isSyncing) return;
			const force = event.altKey;

			// 同步中：切换为取消按钮
			isSyncing = true;
			const signal = { cancelled: false };
			setIcon(syncButton, 'square');
			syncButton.setAttribute('aria-label', '取消同步');
			syncButton.removeClass('mod-cta');
			syncButton.addClass('mod-warning');
			if (openWebButton) openWebButton.disabled = true;

			// 点击取消
			const cancelHandler = () => {
				signal.cancelled = true;
			};
			syncButton.addEventListener('click', cancelHandler, { once: true });

			try {
				const updatedCount = await this.plugin.startSync(force, signal);
				if (updatedCount !== undefined && !signal.cancelled) {
					this.bookshelfService.clearProgressCache();
					// 等待 Obsidian 的 metadataCache 更新新创建的文件
					if (updatedCount > 0) await new Promise(resolve => setTimeout(resolve, 500));
					await this.loadBookshelf(false);
				}
			} finally {
				// 恢复同步按钮
				isSyncing = false;
				syncButton.removeEventListener('click', cancelHandler);
				updateSyncButton(previewForce);
				if (openWebButton) openWebButton.disabled = false;
			}
		};

		syncLogButton.onclick = () => {
			new SyncLogModal(this.app).open();
		};
		if (openWebButton) {
			openWebButton.onclick = async () => {
				await this.plugin.openPreferredReadingView();
			};
		}

		this.summaryEl = this.contentEl.createDiv({ cls: 'weread-bookshelf-summary' });
		this.emptyStateEl = this.contentEl.createDiv({ cls: 'weread-bookshelf-empty' });
		this.refreshStatusEl = this.contentEl.createDiv({ cls: 'weread-bookshelf-summary-item weread-bookshelf-refresh-status', attr: { role: 'status' } });
		this.gridEl = this.contentEl.createDiv({ cls: 'weread-bookshelf-grid' });

		// 订阅设置变化，监听登录状态改变
		let titleSettings = JSON.stringify([get(settingsStore).removeParens, get(settingsStore).removeParensWhitelist]);
		this.settingsUnsubscribe = settingsStore.subscribe((settings) => {
			const nextTitleSettings = JSON.stringify([settings.removeParens, settings.removeParensWhitelist]);
			if (titleSettings !== nextTitleSettings) {
				titleSettings = nextTitleSettings;
				this.renderBooks();
			}
			const cookieChanged = settings.isCookieValid !== this.previousCookieValid;
			const apiKeyChanged = settings.wereadApiKey !== this.previousApiKey;
			if (cookieChanged || apiKeyChanged) {
				this.previousCookieValid = settings.isCookieValid;
				this.previousApiKey = settings.wereadApiKey;
				this.loadBookshelf();
			}
		});

		void this.loadBookshelf();
	}

	async onClose() {
		this.loadGeneration++;
		this.disposeBatch?.();
		this.disposeBatch = undefined;
		if (this.settingsUnsubscribe) {
			this.settingsUnsubscribe();
		}
		this.contentEl.empty();
	}

	private async loadBookshelf(refreshRemote = true): Promise<void> {
		const generation = ++this.loadGeneration;
		const settings = get(settingsStore);
		this.sortMode = settings.bookshelfSortMode;
		this.viewMode = settings.bookshelfViewMode;
		this.groupByYear = settings.bookshelfGroupByYear;
		this.loading = false;
		try {
			const initial = await this.bookshelfService.getInitialBookshelfBooks();
			if (generation !== this.loadGeneration) return;
			this.shelfBooks = initial.books;
			this.localSnapshot = initial.localOnly;
			this.renderBooks();
			if (!refreshRemote) { this.refreshStatusEl.setText(''); return; }
			const hasLogin = Boolean(settings.wereadApiKey) || (settings.isCookieValid && settings.cookies.length > 0);
			if (!hasLogin) {
				this.refreshStatusEl.setText('当前显示本地书籍；配置登录信息后可刷新远端书架。');
				return;
			}
			this.refreshStatusEl.setText('正在后台更新书架…');
			const remoteBooks = await this.bookshelfService.getBookshelfBooks();
			if (generation !== this.loadGeneration) return;
			this.shelfBooks = remoteBooks;
			this.localSnapshot = false;
			this.renderBooks();
			this.refreshStatusEl.setText('');
		} catch (error: unknown) {
			if (generation !== this.loadGeneration) return;
			this.refreshStatusEl.setText(`刷新失败，保留当前列表：${error instanceof Error ? error.message : '请稍后重试'}`);
		}
	}

	private renderUnloggedState(): void {
		this.summaryEl.empty();
		const card = this.summaryEl.createDiv({ cls: 'weread-bookshelf-unlogged-card' });

		const content = card.createDiv({ cls: 'weread-bookshelf-unlogged-content' });
		content.createDiv({ cls: 'weread-bookshelf-unlogged-title', text: '请先设置 API Key' });
		content.createDiv({
			cls: 'weread-bookshelf-unlogged-description',
			text: '请点击右上角设置按钮配置 API Key'
		});

		const button = content.createEl('button', {
			cls: 'weread-bookshelf-unlogged-button',
			text: '前往设置'
		});
		button.onclick = () => {
			this.plugin.openWereadSettingsTab();
		};
	}

	private updateGenreFilter(): void {
		if (!this.genreSelect) return;
		const categories = [
			...new Set(
				this.shelfBooks
					.map((book) => getBookshelfCategory(book.category))
					.filter((category): category is string => Boolean(category))
			)
		].sort((a, b) => a.localeCompare(b, 'zh-CN'));
		const options = [
			['all', '全部分类'],
			...categories.map((category) => [`category:${category}`, category])
		];
		if (this.shelfBooks.some((book) => !getBookshelfCategory(book.category)))
			options.push(['unknown', '暂未获取分类']);
		if (!options.some(([value]) => value === this.genreFilter)) this.genreFilter = 'all';
		if (
			JSON.stringify(
				Array.from(this.genreSelect.options).map((option) => [option.value, option.text])
			) !== JSON.stringify(options)
		) {
			this.genreSelect.replaceChildren();
			for (const [value, text] of options)
				this.genreSelect.createEl('option', { value, text });
		}
		this.genreSelect.value = this.genreFilter;
	}

	private renderBooks(): void {
		this.disposeBatch?.();
		this.disposeBatch = undefined;
		this.updateGenreFilter();
		const filteredBooks = this.getFilteredBooks();
		this.gridEl.empty();
		this.emptyStateEl.empty();

		const settings = get(settingsStore);
		this.renderSummaryCard(filteredBooks, settings);

		if (filteredBooks.length === 0) {
			this.emptyStateEl.setText(this.localSnapshot && this.shelfBooks.length === 0 ? '暂无本地书籍，等待远端书架更新。' : '没有找到匹配的书籍');
			return;
		}

		if (this.viewMode === 'cover') {
			const coverGrid = this.gridEl.createDiv({ cls: 'weread-bookshelf-cover-grid' });
			this.disposeBatch = renderBatches(this.gridEl, filteredBooks, BOOKSHELF_BATCH_SIZE, '本', (batch) => {
				for (const book of batch) this.renderCoverCard(book, coverGrid);
			});
			return;
		}

		if (this.shouldGroupByYear()) {
			const rows = this.groupBooksByYear(filteredBooks).flatMap(({ year, books }) =>
				books.map((book) => ({ year, book }))
			);
			const groups = new Map<string, HTMLElement>();
			this.disposeBatch = renderBatches(this.gridEl, rows, BOOKSHELF_BATCH_SIZE, '本', (batch) => {
				for (const { year, book } of batch) {
					let groupGrid = groups.get(year);
					if (!groupGrid) {
						const section = this.gridEl.createDiv({ cls: 'weread-bookshelf-group' });
						section.createEl('h3', {
							cls: 'weread-bookshelf-group-title',
							text: year === UNKNOWN_YEAR_LABEL ? year : `${year} 年`
						});
						groupGrid = section.createDiv({ cls: 'weread-bookshelf-group-grid' });
						groups.set(year, groupGrid);
					}
					this.renderBookCard(book, groupGrid);
				}
			});
			return;
		}

		const defaultGrid = this.gridEl.createDiv({ cls: 'weread-bookshelf-group-grid' });
		this.disposeBatch = renderBatches(this.gridEl, filteredBooks, BOOKSHELF_BATCH_SIZE, '本', (batch) => {
			for (const book of batch) this.renderBookCard(book, defaultGrid);
		});
	}

	private renderSummaryCard(filteredBooks: BookshelfBook[], settings: any): void {
		this.summaryEl.empty();
		const card = this.summaryEl.createDiv({ cls: 'weread-bookshelf-summary-card' });

		// Book count section
		const bookSection = card.createDiv({ cls: 'weread-bookshelf-summary-item' });
		const bookIcon = bookSection.createDiv({ cls: 'weread-bookshelf-summary-icon' });
		setIcon(bookIcon, 'book');
		bookSection.createDiv({
			cls: 'weread-bookshelf-summary-value',
			text: `${filteredBooks.length} 本书`
		});
		bookSection.setAttribute('aria-label', `展示书籍: ${filteredBooks.length} 本`);

		// Notes count section (noteCount + reviewCount)
		const totalNotes = filteredBooks.reduce((sum, book) => sum + book.noteCount + book.reviewCount, 0);
		const noteSection = card.createDiv({ cls: 'weread-bookshelf-summary-item' });
		const noteIcon = noteSection.createDiv({ cls: 'weread-bookshelf-summary-icon' });
		setIcon(noteIcon, 'pencil');
		noteSection.createDiv({
			cls: 'weread-bookshelf-summary-value',
			text: `${totalNotes} 个笔记`
		});
		noteSection.setAttribute('aria-label', `笔记总数: ${totalNotes}`);

		// Year groups section (only show when grouping by year)
		if (this.shouldGroupByYear()) {
			const groupedBooks = this.groupBooksByYear(filteredBooks);
			const yearSection = card.createDiv({ cls: 'weread-bookshelf-summary-item' });
			const yearIcon = yearSection.createDiv({ cls: 'weread-bookshelf-summary-icon' });
			setIcon(yearIcon, 'calendar');
			yearSection.createDiv({
				cls: 'weread-bookshelf-summary-value',
				text: `${groupedBooks.length} 年`
			});
			yearSection.setAttribute('aria-label', `年份分组: ${groupedBooks.length} 年`);
		}

		// Last sync time section
		const syncSection = card.createDiv({ cls: 'weread-bookshelf-summary-item' });
		const syncIcon = syncSection.createDiv({ cls: 'weread-bookshelf-summary-icon' });
		setIcon(syncIcon, 'clock');
		let syncText: string;
		let syncLabel: string;
		if (settings.lastSyncTime > 0) {
			syncText = getRelativeTimeInChinese(settings.lastSyncTime);
			syncLabel = `上次同步: ${new Date(settings.lastSyncTime).toLocaleString()}`;
		} else {
			syncText = '尚未同步';
			syncLabel = '尚未同步';
		}
		syncSection.createDiv({
			cls: 'weread-bookshelf-summary-value',
			text: syncText
		});
		syncSection.setAttribute('aria-label', syncLabel);

		// Updated books count section
		const updateSection = card.createDiv({ cls: 'weread-bookshelf-summary-item' });
		const updateIcon = updateSection.createDiv({ cls: 'weread-bookshelf-summary-icon' });
		setIcon(updateIcon, 'refresh-ccw');
		updateSection.createDiv({
			cls: 'weread-bookshelf-summary-value',
			text: `${settings.lastSyncBookCount} 本`
		});
		updateSection.setAttribute('aria-label', `更新数量: ${settings.lastSyncBookCount} 本`);
		card.appendChild(this.refreshStatusEl);
	}

	private renderCoverCard(book: BookshelfBook, container: HTMLElement): void {
		const displayTitle = formatBookTitle(book.title, get(settingsStore));
		const card = container.createDiv({ cls: 'weread-bookshelf-cover-card' });
		card.setAttr('aria-label', `查看《${displayTitle}》详情`);
		card.onclick = () => {
			this.openBookDetail(book);
		};

		// 悬浮操作图标（复用现有同步/删除/阅读按钮逻辑）
		const coverTopActions = card.createDiv({ cls: 'weread-bookshelf-card-top-actions' });
		this.renderActionIcons(book, coverTopActions);

		if (book.cover) {
			const cover = card.createEl('img', {
				cls: 'weread-bookshelf-cover-card-img'
			});
			cover.loading = 'lazy';
			cover.decoding = 'async';
			cover.src = book.cover;
			cover.alt = displayTitle;
		} else {
			card.createDiv({
				cls: 'weread-bookshelf-card-cover-placeholder',
				text: '无封面'
			});
		}

		// 封面下方书名（由用户设置决定是否展示）
		if (get(settingsStore).bookshelfShowCoverTitle) {
			const title = card.createDiv({
				cls: 'weread-bookshelf-cover-card-title',
				text: displayTitle
			});
			if (book.hasLocalFile) {
				title.setAttr('aria-label', `打开《${displayTitle}》本地文件`);
				title.onclick = async (event) => {
					event.stopPropagation();
					await this.openLocalFile(book);
				};
			}
		}
	}

	private renderBookCard(book: BookshelfBook, container: HTMLElement = this.gridEl): void {
		const displayTitle = formatBookTitle(book.title, get(settingsStore));
		const card = container.createDiv({ cls: 'weread-bookshelf-card is-clickable' });
		card.setAttr('aria-label', `查看《${displayTitle}》详情`);
		card.onclick = () => {
			this.openBookDetail(book);
		};
		const cardTopActions = card.createDiv({ cls: 'weread-bookshelf-card-top-actions' });
		this.renderActionIcons(book, cardTopActions);

		const coverWrap = card.createDiv({
			cls: `weread-bookshelf-card-cover-wrap${book.hasLocalFile ? ' is-clickable' : ''}`
		});
		if (book.hasLocalFile) {
			coverWrap.setAttr('aria-label', `查看《${displayTitle}》详情`);
			coverWrap.onclick = async (event) => {
				event.stopPropagation();
				this.openBookDetail(book);
			};
		}
		if (book.cover) {
			const cover = coverWrap.createEl('img', {
				cls: 'weread-bookshelf-card-cover'
			});
			cover.loading = 'lazy';
			cover.decoding = 'async';
			cover.src = book.cover;
			cover.alt = displayTitle;
		} else {
			coverWrap.createDiv({
				cls: 'weread-bookshelf-card-cover-placeholder',
				text: '无封面'
			});
		}

		const details = card.createDiv({ cls: 'weread-bookshelf-card-details' });
		const title = details.createDiv({
			cls: 'weread-bookshelf-card-title',
			text: displayTitle
		});
		if (book.hasLocalFile) {
			title.addClass('is-clickable');
			title.setAttr('aria-label', `打开《${displayTitle}》本地文件`);
			title.onclick = async (event) => {
				event.stopPropagation();
				await this.openLocalFile(book);
			};
		}
		details.createDiv({
			cls: 'weread-bookshelf-card-author',
			text: book.author
		});

		const badgeGroup = details.createDiv({ cls: 'weread-bookshelf-badges' });
		this.renderBadges(book, badgeGroup);

		details.createDiv({
			cls: 'weread-bookshelf-card-meta',
			text: `划线 ${book.noteCount} · 想法 ${book.reviewCount}`
		});
		details.createDiv({
			cls: 'weread-bookshelf-card-meta',
			text: `最近阅读 ${this.getLastReadDateText(book)}`
		});
	}

	private renderActionIcons(book: BookshelfBook, container: HTMLElement): void {
		if (book.remoteExists && !book.hasLocalFile) {
			const syncButton = container.createEl('button', {
				cls: 'clickable-icon weread-bookshelf-icon-button',
				attr: { 'aria-label': '同步此书' }
			});
			setIcon(syncButton, 'refresh-ccw');
			syncButton.onclick = async (event) => {
				event.stopPropagation();
				syncButton.disabled = true;
				try {
					await this.plugin.syncBookById(book.bookId);
					// 等待 Obsidian 的 metadataCache 更新新创建的文件
					await new Promise(resolve => setTimeout(resolve, 500));
					await this.loadBookshelf();
				} catch (error) {
                    new Notice(error instanceof Error ? error.message : '同步失败，请重试');
                } finally {
					syncButton.disabled = false;
				}
			};
		}

		if (this.isDisplayLocalOnly(book) && book.localFile?.file?.path) {
			const deleteButton = container.createEl('button', {
				cls: 'clickable-icon weread-bookshelf-icon-button',
				attr: { 'aria-label': '删除本地文件' }
			});
			setIcon(deleteButton, 'trash');
			deleteButton.onclick = async (event) => {
				event.stopPropagation();
				new ConfirmDeleteModal(this.app, book.title, async () => {
					deleteButton.disabled = true;
					try {
						await this.plugin.deleteLocalBookByPath(book.localFile.file.path);
						await this.loadBookshelf();
					} finally {
						deleteButton.disabled = false;
					}
				}).open();
			};
		}

	}

	private renderBadges(book: BookshelfBook, container: HTMLElement): void {
		const labels: string[] = [];
		if (this.isDisplayLocalOnly(book)) {
			labels.push('仅本地');
		} else if (this.isDisplaySynced(book)) {
			labels.push('已同步');
		} else if (!book.hasLocalFile) {
			labels.push('仅远程');
		}
		labels.push(book.isArticle ? '公众号' : '图书');

		// 添加阅读状态标签
		if (book.hasLocalFile && book.localFile?.finishedDate) {
			labels.push('已读');
		} else if (book.hasLocalFile) {
			labels.push('在读');
		}

		if (book.syncFilter && !book.syncFilter.includedByCurrentSettings) {
			labels.push(...book.syncFilter.reasonLabels);
		}

		for (const label of labels) {
			container.createDiv({
				cls: 'weread-bookshelf-badge',
				text: label
			});
		}
	}

	private getFilteredBooks(): BookshelfBook[] {
		const keyword = this.searchKeyword;
		const saveArticleToggle = get(settingsStore).saveArticleToggle;
		return [...this.shelfBooks]
			.filter((book) => {
				const category = getBookshelfCategory(book.category);
				if (
					this.genreFilter &&
					this.genreFilter !== 'all' &&
					(category ? `category:${category}` : 'unknown') !== this.genreFilter
				)
					return false;
				const searchMatched =
					keyword.length === 0 ||
					`${book.title} ${book.author}`.toLowerCase().includes(keyword);
				if (!searchMatched) {
					return false;
				}

				// 如果关闭了公众号同步，自动过滤掉公众号书籍
				if (!saveArticleToggle && book.isArticle) {
					return false;
				}

				if (this.categoryFilter === 'book' && book.isArticle) {
					return false;
				}
				if (this.categoryFilter === 'article' && !book.isArticle) {
					return false;
				}

				if (
					!this.localSnapshot && this.syncStatusFilter === 'remoteOnly' &&
					(this.isDisplayLocalOnly(book) || book.hasLocalFile)
				) {
					return false;
				}
				if (!this.localSnapshot && this.syncStatusFilter === 'synced' && !this.isDisplaySynced(book)) {
					return false;
				}
				if (!this.localSnapshot && this.syncStatusFilter === 'localOnly' && !this.isDisplayLocalOnly(book)) {
					return false;
				}

				if (this.readingStatusFilter !== 'all') {
					const isFinished = this.isBookFinished(book);
					if (this.readingStatusFilter === 'finished' && !isFinished) {
						return false;
					}
					if (this.readingStatusFilter === 'reading' && isFinished) {
						return false;
					}
				}

				return true;
			})
			.sort((left, right) => this.sortBooks(left, right));
	}

	private sortBooks(left: BookshelfBook, right: BookshelfBook): number {
		if (this.sortMode === 'title') {
			return left.title.localeCompare(right.title);
		}
		return this.getRecentValue(right) - this.getRecentValue(left);
	}

	private shouldGroupByYear(): boolean {
		return this.groupByYear && this.sortMode === 'recent';
	}

	private groupBooksByYear(books: BookshelfBook[]): Array<{
		year: string;
		books: BookshelfBook[];
	}> {
		const groupedBooks = new Map<string, BookshelfBook[]>();
		for (const book of books) {
			const year = this.getReadYear(book);
			const yearBooks = groupedBooks.get(year);
			if (yearBooks) {
				yearBooks.push(book);
				continue;
			}
			groupedBooks.set(year, [book]);
		}
		return Array.from(groupedBooks.entries()).map(([year, yearBooks]) => ({
			year,
			books: yearBooks
		}));
	}

	private getRecentValue(book: BookshelfBook): number {
		if (book.lastReadDate) {
			const parsedDate = moment(book.lastReadDate, 'YYYY-MM-DD', true);
			if (parsedDate.isValid()) {
				return parsedDate.unix();
			}
		}
		return 0;
	}

	private getReadYear(book: BookshelfBook): string {
		if (!book.lastReadDate) {
			return UNKNOWN_YEAR_LABEL;
		}
		const parsedDate = moment(
			book.lastReadDate,
			['YYYY-MM-DD', 'YYYY/M/D', 'YYYY/MM/DD'],
			true
		);
		return parsedDate.isValid() ? parsedDate.format('YYYY') : UNKNOWN_YEAR_LABEL;
	}

	private getLastReadDateText(book: BookshelfBook): string {
		return (
			book.lastReadDate ??
			book.progress.readingDateText ??
			book.progress.finishedDateText ??
			'暂无'
		);
	}

	private isDisplaySynced(book: BookshelfBook): boolean {
		return !this.localSnapshot && book.hasLocalFile && this.isRemoteIncludedInCurrentSettings(book);
	}

	private isDisplayLocalOnly(book: BookshelfBook): boolean {
		return !this.localSnapshot && book.hasLocalFile && !this.isRemoteIncludedInCurrentSettings(book);
	}

	private isBookFinished(book: BookshelfBook): boolean {
		// 检查本地文件的 finishedDate 来判断是否已读
		return book.hasLocalFile && book.localFile?.finishedDate !== undefined;
	}

	private isRemoteIncludedInCurrentSettings(book: BookshelfBook): boolean {
		if (!book.remoteExists) {
			return false;
		}
		return book.syncFilter?.includedByCurrentSettings ?? true;
	}

	private openBookDetail(book: BookshelfBook): void {
		const localPath = book.localFile?.file?.path || '';
		void this.showDetail({ bookId: book.bookId, bookTitle: book.title, bookCover: book.cover, localFilePath: localPath });
	}

	private async openLocalFile(book: BookshelfBook): Promise<void> {
		if (!book.localFile?.file) {
			new Notice('该书暂无本地文件');
			return;
		}
		const leaf = this.app.workspace.getLeaf(true);
		await leaf.openFile(book.localFile.file);
		this.app.workspace.revealLeaf(leaf);
}
}
