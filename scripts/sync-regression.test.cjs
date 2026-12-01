// Run: npm test; one case: node --test --test-name-pattern="atomic" scripts/sync-regression.test.cjs
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');
const yaml = require('js-yaml');
const root = path.resolve(__dirname, '..');

function harness() {
	const cache = new Map();
	const requests = [];
	const queue = [];
	const obsidian = {
		ItemView: class {},
        Component: class {},
		Modal: class {},
		Platform: { isDesktopApp: true },
		Notice: class {
			hide() {}
			setMessage() {}
		},
		TFile: class {},
		TFolder: class {},
		parseYaml: yaml.load,
		stringifyYaml: (value) => yaml.dump(value),
		requestUrl: async (request) => {
			requests.push(JSON.parse(request.body));
			if (!queue.length) throw new Error('No mock response');
			return { json: queue.shift() };
		}
	};
	const context = vm.createContext({
        btoa,
		console: { log() {}, debug() {}, warn() {}, error() {} },
		window: {
			moment: (time = Date.now()) => ({
				format: () => new Date(time).toISOString().slice(0, 10)
			})
		},
		setTimeout: () => 0,
		clearTimeout,
		document: { createDocumentFragment: () => element() }
	});
	vm.runInContext('Array.prototype.first = function () { return this[0]; };', context);
	function element() {
		return { createDiv: element, setText() {}, style: {} };
	}
	function load(filename) {
		filename = path.resolve(root, filename);
		if (!path.extname(filename)) filename += '.ts';
		if (filename.endsWith('.css')) return {};
		if (cache.has(filename)) return cache.get(filename).exports;
		if (filename.endsWith('.njk') || filename.endsWith('.html'))
			return fs.readFileSync(filename, 'utf8');
		const module = { exports: {} };
		cache.set(filename, module);
		const source = ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
			compilerOptions: {
				target: ts.ScriptTarget.ES2021,
				module: ts.ModuleKind.CommonJS,
				esModuleInterop: true
			}
		}).outputText;
		const localRequire = (id) =>
			id === 'obsidian'
				? obsidian
				: id.startsWith('.')
					? load(path.resolve(path.dirname(filename), id))
					: require(id);
		vm.runInContext(`(function(require,module,exports){${source}\n})`, context, { filename })(
			localRequire,
			module,
			module.exports
		);
		return module.exports;
	}
	return { load, queue, requests };
}

const legacy =
	'# 元数据\nold metadata\n\n# 高亮划线\nold highlights\n\n# 读书笔记\n我的原文\n## 我的分析\n\n# 本书评论\nold review\n';
const fresh =
	'# 元数据\nnew metadata\n\n# 高亮划线\nnew highlights\n\n# 读书笔记\nREMOTE NOTES MUST NOT APPEAR\n\n# 本书评论\nnew review\n';

test('legacy migration preserves local notes verbatim and repeated sync is stable', () => {
	const { load } = harness();
	const { mergeManagedSections } = load('src/utils/managedSections.ts');
	const merged = mergeManagedSections(legacy, fresh);
	assert.ok(merged.includes('# 读书笔记\n我的原文\n## 我的分析\n\n'));
	assert.ok(merged.includes('new highlights'));
	assert.ok(!merged.includes('REMOTE NOTES MUST NOT APPEAR'));
	assert.equal(mergeManagedSections(merged, fresh), merged);
});

test('local subheadings and fenced first-level headings remain untouched', () => {
 const { mergeManagedSections } = harness().load('src/utils/managedSections.ts');
 const local = '# 读书笔记\n## 本书评论\n```md\n# 本书评论\n```\n';
 const existing = '前言\n' + legacy.replace('# 读书笔记\n我的原文\n## 我的分析\n\n', local);
 const merged = mergeManagedSections(existing, fresh);
 assert.ok(merged.includes(local));
 assert.ok(merged.startsWith('前言\n'));
 assert.ok(!merged.includes('<!-- weread:'));
});

test('CRLF local note bytes survive migration and later updates', () => {
	const { load } = harness();
	const { mergeManagedSections } = load('src/utils/managedSections.ts');
	const note = '# 读书笔记\r\n我的原文\r\n## 我的分析\r\n\r\n';
	const migrated = mergeManagedSections(legacy.replaceAll('\n', '\r\n'), fresh);
	assert.ok(migrated.includes(note));
	assert.ok(mergeManagedSections(migrated, fresh).includes(note));
});

test('missing, duplicate, reordered and extra first-level headings fail closed', () => {
 const { mergeManagedSections } = harness().load('src/utils/managedSections.ts');
 for (const invalid of [
  legacy.replace('# 读书笔记', '## 读书笔记'),
  legacy.replace('我的原文', '# 本书评论'),
  legacy.replace('我的原文', '# 自写一级标题'),
  legacy.replace('# 元数据', '# 高亮划线').replace('# 高亮划线\nold highlights', '# 元数据\nold highlights')
 ]) assert.throws(() => mergeManagedSections(invalid, fresh));
 assert.throws(() => mergeManagedSections(legacy, '# 不兼容模板'));
});

test('new notes never contain remotely generated personal-note sections', () => {
	const { load } = harness();
	const { prepareNotebookBody } = load('src/utils/managedSections.ts');
	assert.ok(!prepareNotebookBody(fresh, true).includes('REMOTE NOTES'));
	assert.ok(!prepareNotebookBody(prepareNotebookBody(fresh), true).includes('REMOTE NOTES'));
});

test('catalog selects finished or positive progress, independent of isStartReading and timestamps', async () => {
	const { load } = harness();
	const { getBookCatalog } = load('src/bookCatalog.ts');
	const ids = ['done', 'reading', 'brief', 'zero'];
	const api = {
		getShelf: async () => ({
			books: ids.map((id, i) => ({
				bookId: id,
				title: id,
				finishReading: i === 0 ? 1 : 0,
				readUpdateTime: 123
			}))
		}),
		getReadingNotebooks: async () => [],
		getReadingProgress: async (id) => ({
			book: { progress: id === 'reading' ? 42 : 0, isStartReading: 0, readingTime: 100 }
		})
	};
	const result = await getBookCatalog(api);
	assert.equal(result.map((book) => book.bookId).join(','), 'done,reading');
	assert.equal(result[0].noteCount, 0);
	await assert.rejects(() =>
		getBookCatalog({
			...api,
			getReadingProgress: async () => {
				throw new Error('unavailable');
			}
		})
	);
	assert.equal((await getBookCatalog(api, { cancelled: true })).length, 0);
});

test('reading scope ignores note count but still honors black and white lists', () => {
	const { load } = harness();
	const { evaluateMetadataSyncFilter } = load('src/syncFilter.ts');
	const context = {
		syncScope: 'reading',
		syncMode: 'blacklist',
		noteCountLimit: 10,
		saveArticleToggle: true,
		blacklistedBookIds: new Set(),
		whitelistedBookIds: new Set()
	};
	const book = { bookId: '123', noteCount: 0 };
	assert.equal(evaluateMetadataSyncFilter(book, context).includedByCurrentSettings, true);
	context.blacklistedBookIds.add('123');
	assert.equal(evaluateMetadataSyncFilter(book, context).includedByCurrentSettings, false);
	context.syncMode = 'whitelist';
	assert.equal(evaluateMetadataSyncFilter(book, context).includedByCurrentSettings, false);
	context.whitelistedBookIds.add('123');
	assert.equal(evaluateMetadataSyncFilter(book, context).includedByCurrentSettings, true);
});

test('pagination failures do not become empty success; duplicate cursors are rejected', async () => {
	const h = harness();
	const { settingsStore } = h.load('src/settings.ts');
	settingsStore.actions.setWereadApiKey('test-only');
	const Api = h.load('src/api-v2.ts').default;
	h.queue.push({ books: [{ bookId: '1', sort: 10 }], hasMore: 1 }, { errcode: -1 });
	await assert.rejects(() => new Api().getNotebooks());
	h.queue.push(
		{ books: [{ bookId: '1', sort: 10 }], hasMore: 1 },
		{ books: [{ bookId: '1', sort: 10 }], hasMore: 1 }
	);
	await assert.rejects(() => new Api().getNotebooks());
	h.queue.push(
		{ books: [{ bookId: '1', sort: 10 }], hasMore: 1 },
		{ books: [{ bookId: '2', sort: 9 }], hasMore: 0 }
	);
	assert.equal((await new Api().getNotebooks()).books.length, 2);
	assert.equal(h.requests.at(-1).lastSort, 10);
});

test('reviews include every page and reject a failed or non-advancing page', async () => {
	const h = harness();
	h.load('src/settings.ts').settingsStore.actions.setWereadApiKey('test-only');
	const Api = h.load('src/api-v2.ts').default;
	h.queue.push(
		{ reviews: [{ reviewId: 'a' }], hasMore: '1', synckey: '5', totalCount: 2 },
		{ reviews: [{ review: { reviewId: 'a' } }, { reviewId: 'b' }], hasMore: 0, totalCount: 2 }
	);
	assert.equal((await new Api().getNotebookReviews('123')).reviews.length, 2);
	assert.deepEqual(h.requests.map((request) => request.synckey), [0, 5]);
	assert.ok(h.requests.every((request) => !Object.hasOwn(request, 'count')));
	h.queue.push({ reviews: [], hasMore: 1, synckey: 0 });
	await assert.rejects(() => new Api().getNotebookReviews('123'));
	h.queue.push({ reviews: [], hasMore: 1, synckey: 1 }, { errcode: -1 });
	await assert.rejects(() => new Api().getNotebookReviews('123'));
});

test('reviews accept more than 100 items and reject an incomplete result before sync', async () => {
	const h = harness();
	h.load('src/settings.ts').settingsStore.actions.setWereadApiKey('test-only');
	const Api = h.load('src/api-v2.ts').default;
	const api = new Api();
	const reviews = Array.from({ length: 120 }, (_, i) => ({ review: { reviewId: String(i) } }));
	h.queue.push({ reviews, totalCount: 120, hasMore: 0 });
	assert.equal((await api.getNotebookReviews('123')).reviews.length, 120);
	assert.equal(Object.hasOwn(h.requests[0], 'count'), false);

	h.queue.push({ reviews: reviews.slice(0, 100), totalCount: 120, hasMore: 0 });
	await assert.rejects(() => api.getNotebookReviews('123'), /书评获取不完整/);

	h.queue.push({ reviews: [...reviews.slice(0, 119), reviews[0]], totalCount: 120, hasMore: 0 });
	await assert.rejects(() => api.getNotebookReviews('123'), /书评获取不完整/);
});

test('both gateway paths use WeRead Skill 1.0.6', async () => {
	const h = harness();
	h.load('src/settings.ts').settingsStore.actions.setWereadApiKey('test-only');
	const ApiV2 = h.load('src/api-v2.ts').default;
	const Api = h.load('src/api.ts').default;
	h.queue.push({ books: [] }, { readTimes: {} });
	await new ApiV2().getShelf();
	await new Api().getReadingStats('monthly');
	assert.deepEqual(h.requests, [
		{ api_name: '/shelf/sync', skill_version: '1.0.6' },
		{ api_name: '/readdata/detail', skill_version: '1.0.6', mode: 'monthly' }
	]);
});

test('empty YAML is accepted; malformed YAML boundaries are rejected', () => {
	const { splitFrontmatter } = harness().load('src/utils/managedSections.ts');
	assert.equal(splitFrontmatter('---\n---\nbody').body, 'body');
	assert.equal(splitFrontmatter('---\r\n---\r\nbody').yaml, '');
	assert.throws(() => splitFrontmatter('---\na: b\nbody'));
});

function notebook() {
	return {
		metaData: {
			bookId: '123',
			title: '测试书',
			author: '作者',
			cover: '',
			noteCount: 0,
			reviewCount: 0,
			lastReadDate: '2026-10-11',
			finishReading: 1,
			readInfo: { readingProgress: 28, readingTime: 60, readingBookDate: 0, finishedDate: 0 }
		},
		chapterHighlights: [],
		bookReview: { bookReviews: [], chapterReviews: [] }
	};
}

test('frontmatter preserves custom properties, uses marked finish and removes stale dates', () => {
	const { load } = harness();
	const { buildFrontMatter } = load('src/utils/frontmatter.ts');
	const { splitFrontmatter } = load('src/utils/managedSections.ts');
	const current =
		'---\ntags: [mine]\ncustom: keep\nfinishedDate: old\nreadingDate: old\n---\nbody';
	const result = buildFrontMatter('---\ncustom: remote\n---\nnew body', notebook(), current);
	const props = yaml.load(splitFrontmatter(result).yaml);
	assert.equal(props.custom, 'keep');
	assert.deepEqual(props.tags, ['mine']);
	assert.equal(props.readingStatus, '4');
	assert.equal(props.progress, '28%');
	assert.equal(props.finishedDate, undefined);
	assert.equal(props.readingDate, undefined);
	assert.throws(() => buildFrontMatter('body', notebook(), '---\nunclosed'));
});

test('atomic file update retains an edit made after the initial read, and skips identical output', async () => {
	const h = harness();
	const FileManager = h.load('src/fileManager.ts').default;
	const book = notebook();
	book.metaData.file = { file: { path: 'book.md' }, new: true };
	let content = '---\nbookId: "123"\ncustom: keep\n---\n' + legacy;
	let processCalls = 0;
	const vault = {
		read: async () => content,
		process: async (_file, callback) => {
			processCalls++;
			content = callback(content.replace('我的原文', '刚刚输入的原文'));
			return content;
		}
	};
	const manager = new FileManager(vault, {}, {});
	await manager.saveNotebook(book);
	assert.ok(content.includes('刚刚输入的原文'));
	assert.ok(content.includes('custom: keep'));
	await manager.saveNotebook(book);
	assert.equal(processCalls, 1);
	content = content.replace(/\r?\n/g, '\r\n').replace(/^(---\r)\n/, '---\n');
	const mixedNewlines = content;
	assert.equal(await manager.saveNotebook(book), null);
	assert.equal(processCalls, 1, 'a newline-only difference must not call Vault.process');
	assert.equal(content, mixedNewlines);
});

test('all built-in themes produce managed regions and an empty local notes section', () => {
	const h = harness();
	const { BUILT_IN_THEMES } = h.load('src/settings.ts');
	const Renderer = h.load('src/renderer.ts').Renderer;
	const { prepareNotebookBody, splitFrontmatter } = h.load('src/utils/managedSections.ts');
	for (const theme of BUILT_IN_THEMES) {
		const rendered = new Renderer().renderWithTemplate(
			theme.template,
			notebook(),
			theme.trimBlocks
		);
		const managed = prepareNotebookBody(splitFrontmatter(rendered).body, true);
		assert.match(managed, /# 读书笔记\r?\n\r?\n# 本书评论/);
		assert.ok(!managed.includes('<!-- weread:'));
	}
});

test('full sync and force sync update zero-highlight books without touching personal notes', async () => {
	const h = harness();
	const FileManager = h.load('src/fileManager.ts').default;
	const Sync = h.load('src/syncNotebooks.ts').default;
	const { settingsStore } = h.load('src/settings.ts');
	const file = { path: 'book.md', basename: '测试书' };
	let content =
		'---\ndoc_type: weread-highlights-reviews\nbookId: "123"\nnoteCount: 0\nreviewCount: 0\n---\n' +
		legacy;
	const vault = {
		getMarkdownFiles: () => [file],
		read: async () => content,
		process: async (_file, fn) => (content = fn(content))
	};
	const metadata = { getFileCache: () => ({ frontmatter: yaml.load(content.split('---')[1]) }) };
	let progress = 42;
	let failReviews = false;
	let reviewContent = '';
	const api = {
		getShelf: async () => ({ books: [{ bookId: '123', title: '测试书', finishReading: 0 }] }),
		getReadingNotebooks: async () => [],
		getReadingProgress: async () => ({
			book: { progress, readingTime: 100, startReadingTime: 0, finishTime: 0 }
		}),
		getBook: async () => ({ title: '测试书', newRating: 80 }),
		getNotebookHighlights: async () => ({ updated: [], chapters: [] }),
		getNotebookReviews: async () =>
			failReviews
				? undefined
				: {
						reviews: reviewContent
							? [
									{
										review: {
											type: 4,
											content: reviewContent,
											createTime: 1,
											reviewId: 'r1'
										}
									}
								]
							: []
					},
		getChapters: async () => ({ data: [{ updated: [] }] })
	};
	const sync = new Sync(new FileManager(vault, metadata, {}), api, vault);
	assert.equal(await sync.syncNotebooks(false, '2026-10-11'), 1);
	assert.ok(content.includes('progress: 42%'));
	assert.ok(content.includes('# 读书笔记\n我的原文\n## 我的分析\n\n'));
	progress = 50;
	reviewContent = '远端的新书评';
	assert.equal(await sync.syncNotebooks(true, '2026-10-11'), 1);
	assert.ok(content.includes('progress: 50%'));
	assert.ok(content.includes('远端的新书评'));
	assert.ok(content.includes('# 读书笔记\n我的原文\n## 我的分析\n\n'));
	const beforeFailure = content;
	failReviews = true;
	assert.equal(await sync.syncNotebooks(true, '2026-10-11'), 0);
	assert.equal(content, beforeFailure);
	assert.equal(require('svelte/store').get(settingsStore).syncLogs[0].success, false);
});

test('writer failures propagate and do not overwrite files with malformed boundaries', async () => {
	const h = harness();
	const FileManager = h.load('src/fileManager.ts').default;
	const book = notebook();
	book.metaData.file = { file: { path: 'book.md' }, new: true };
	let calls = 0;
	const manager = new FileManager(
		{
			read: async () => '# 私人文件\n不可覆盖',
			process: async () => {
				calls++;
			}
		},
		{},
		{}
	);
	await assert.rejects(() => manager.saveNotebook(book));
	assert.equal(calls, 0);
});

module.exports = { harness };

test('each managed section ends at the next heading and reviews end at EOF', () => {
 const { mergeManagedSections } = harness().load('src/utils/managedSections.ts');
 const result = mergeManagedSections(legacy + 'old review appendix', fresh);
 assert.ok(!result.includes('old metadata'));
 assert.ok(!result.includes('old highlights'));
 assert.ok(!result.includes('old review'));
 assert.ok(result.endsWith('new review\n'));
 assert.equal(mergeManagedSections(result, fresh), result);
});


test('bookshelf first paint is local, refreshes coalesce and failed refresh retains cache', async () => {
 const h = harness();
 const Service = h.load('src/bookshelf.ts').default;
 const store = h.load('src/settings.ts').settingsStore;
 store.actions.setWereadApiKey('account-a');
 let release;
 let requests = 0;
 let fail = false;
 const gate = new Promise((resolve) => { release = resolve; });
 const api = {
  getShelf: async () => { requests++; if (fail) throw new Error('offline'); await gate; return { books: [{ bookId: 'remote', title: '远端书', finishReading: 1 }] }; },
  getReadingNotebooks: async () => [],
  getReadingProgress: async () => ({ book: { progress: 100 } })
 };
 let files = new Map([['local', { bookId: 'local', title: '本地书', file: { basename: '本地书' } }]]);
 const service = new Service({ getNotebookFilesByBookId: async () => files }, api);
 const initial = await service.getInitialBookshelfBooks();
 assert.equal(initial.localOnly, true);
 assert.equal(initial.books[0].title, '本地书');
 assert.equal(requests, 0);
 const first = service.getBookshelfBooks();
 const second = service.getBookshelfBooks();
 assert.equal(requests, 1);
 release();
 await Promise.all([first, second]);
 files = new Map();
 const cached = await service.getInitialBookshelfBooks();
 assert.equal(cached.localOnly, false);
 assert.equal(cached.books.length, 1);
 assert.equal(cached.books[0].title, '远端书');
 fail = true;
 await assert.rejects(service.getBookshelfBooks());
 assert.equal((await service.getInitialBookshelfBooks()).books[0].title, '远端书');
 store.actions.setWereadApiKey('account-b');
 assert.equal((await service.getInitialBookshelfBooks()).localOnly, true);
 assert.equal((await service.getInitialBookshelfBooks()).books.length, 0);
});

test('bookshelf renders before remote resolves and ignores responses after closing', async () => {
 const h = harness();
 h.load('src/settings.ts').settingsStore.actions.setWereadApiKey('test-only');
 const View = h.load('src/components/wereadBookshelf.ts').WereadBookshelfPanel;
 let release;
 const remote = new Promise((resolve) => { release = resolve; });
 const view = Object.create(View.prototype);
 const local = [{ bookId: 'local' }];
 let painted;
 view.loadGeneration = 0;
 view.bookshelfService = { getInitialBookshelfBooks: async () => ({ books: local, localOnly: true }), getBookshelfBooks: () => remote };
 view.renderBooks = () => { painted = view.shelfBooks; };
 view.refreshStatusEl = { setText() {} };
 view.contentEl = { empty() {} };
 const loading = view.loadBookshelf();
 await new Promise((resolve) => setImmediate(resolve));
 assert.equal(painted, local);
 await view.onClose();
 release([{ bookId: 'remote' }]);
 await loading;
 assert.equal(painted, local);
});


test('community mapping routes only public content and unlink restores original book', async () => {
 const h = harness();
 const store = h.load('src/settings.ts').settingsStore;
 const View = h.load('src/components/wereadBookDetailPanel.ts').WereadBookDetailPanel;
 const view = Object.create(View.prototype);
 Object.assign(view, {bookId: 'CB_imported', generation: 0, active: true, pending: new Set(), render() {}});
 const calls = [];
 view.api = {};
 for (const method of ['getBook', 'getProgress', 'getNotebookHighlights', 'getNotebookReviews', 'getBestBookmarks', 'getPublicReviews']) {
  view.api[method] = async (id) => { calls.push([method, id]); return { items: [], chapters: [], reviews: [] }; };
 }
 store.actions.setCommunityBook('CB_imported', { bookId: '123', title: '书城版', author: '作者' });
 await view.loadData();
 assert.deepEqual(calls.slice(0, 4).map((call) => call[1]), Array(4).fill('CB_imported'));
 assert.deepEqual(calls.slice(4).map((call) => call[1]), ['123', '123']);
 assert.equal(view.communitySource.bookId, '123');
 // The same chapter number can refer to different text in the two editions.
 const node = { dataset: {}, createEl() { return this; }, createDiv() { return this; }, createSpan() { return this; } };
 const targets = [];
 view.body = node;
 view.favoriteButton = () => {};
 view.shareButton = () => {};
 view.sourceAndCopy = (_node, chapter, range, _title, _text, target) => targets.push([target, chapter, range]);
 view.renderHighlights([{ chapterUid: 3, range: '1-2', markText: '个人原文' }], [], true);
 view.renderHighlights([{ chapterUid: 47, range: '5-9', markText: '社区原文' }], [], false);
 assert.deepEqual(targets, [['CB_imported', 3, '1-2'], ['123', 47, '5-9']]);
 store.actions.setCommunityBook('CB_imported');
 calls.length = 0;
 await view.loadData();
 assert.equal(view.communitySource, undefined);
 assert.ok(calls.every((call) => call[1] === 'CB_imported'));
});

test('community search accepts scope 17 response groups and deduplicates book IDs', async () => {
 const h = harness();
 h.load('src/settings.ts').settingsStore.actions.setWereadApiKey('test-only');
 h.queue.push({ results: [{ scope: 17, books: [{ bookInfo: { bookId: '123', title: '书城版', author: '作者' } }, { bookInfo: { bookId: '123', title: '书城版', author: '作者' } }] }] });
 const Router = h.load('src/api-router.ts').default;
 const books = await new Router().searchCommunityBooks('书城版');
 assert.equal(books.length, 1);
 assert.equal(books[0].bookId, '123');
 assert.equal(h.requests[0].scope, 10);
 assert.equal(h.requests[0].keyword, '书城版');
 assert.equal(h.requests[0].skill_version, '1.0.6');
});


test('title filtering handles both parentheses, nested groups and whitelist', () => {
 const { formatBookTitle } = harness().load('src/utils/sanitizeTitle.ts');
 const enabled = { removeParens: true };
 assert.equal(formatBookTitle('死灵之书(珍藏版)', enabled), '死灵之书');
 assert.equal(formatBookTitle('书名（上册）正文(附录)', enabled), '书名正文');
 assert.equal(formatBookTitle('书名（修订(第二版)）', enabled), '书名');
 assert.equal(formatBookTitle('书名(未闭合', enabled), '书名(未闭合');
 assert.equal(formatBookTitle('书名(版本)', { removeParens: false }), '书名(版本)');
 assert.equal(formatBookTitle('书名(版本)', { ...enabled, removeParensWhitelist: '书名' }), '书名(版本)');
});


test('export encodes large imported covers safely and rejects non-images', () => {
 const { imageDataUrl, exportErrorMessage } = harness().load('src/utils/exportImage.ts');
 const bytes = new Uint8Array(900000);
 bytes.set([255,216,255]);
 const url = imageDataUrl(bytes.buffer);
 assert.ok(url.startsWith('data:image/jpeg;base64,'));
 assert.deepEqual(Buffer.from(url.split(',')[1], 'base64'), Buffer.from(bytes));
 assert.ok(imageDataUrl(Uint8Array.from([137,80,78,71,13,10,26,10]).buffer).startsWith('data:image/png;'));
 assert.throws(() => imageDataUrl(Uint8Array.from([60,104,116,109,108]).buffer));
 assert.ok(!exportErrorMessage({ type: 'error' }).includes('undefined'));
});

test('detail fallback excludes local writing and rejects ambiguous module boundaries', () => {
 const { getNotebookHighlightSection } = harness().load('src/utils/managedSections.ts');
 assert.equal(getNotebookHighlightSection(legacy), '# 高亮划线\nold highlights\n\n');
 assert.throws(() => getNotebookHighlightSection(legacy.replace('# 读书笔记', '# 高亮划线')));
});


test('shelf genre filters the existing book list without changing type or sync selection', () => {
 const { load } = harness();
 const view = Object.create(load('src/components/wereadBookshelf.ts').WereadBookshelfPanel.prototype);
 const parse = load('src/parser/parseResponse.ts').parseMetadata;
 const service = load('src/bookshelf.ts').default;
 const meta = parse({book:{bookId:'1', title:'科幻书', author:'甲', category:'文学-科幻'}});
 const book = new service({}, {}).buildRemoteBook(meta, undefined, load('src/syncFilter.ts').createSyncFilterContext(load('src/settings.ts').DEFAULT_SETTINGS ?? require('svelte/store').get(load('src/settings.ts').settingsStore)));
 assert.equal(book.category, '文学');
 Object.assign(view, {shelfBooks:[book, {...book, bookId:'2', category:undefined}, {...book,bookId:'3',isArticle:true}], searchKeyword:'', categoryFilter:'book',syncStatusFilter:'all',readingStatusFilter:'all',sortBooks:()=>0});
 for (const [filter, ids] of [['all',['1','2']],['category:文学',['1']],['unknown',['2']]]) {
   view.genreFilter=filter;
   assert.deepEqual(Array.from(view.getFilteredBooks(), b=>b.bookId),ids);
 }
});


test('bookshelf loads more across year groups and discards callbacks from the previous filter', async () => {
	const h = harness();
	const { WereadBookshelfPanel } = h.load('src/components/wereadBookshelf.ts');
	const view = Object.create(WereadBookshelfPanel.prototype);
	const observers = [];
	const ownerDocument = { defaultView: { IntersectionObserver: class {
		constructor(callback) { this.callback = callback; observers.push(this); }
		observe() {}
		disconnect() { this.disconnected = true; }
	} } };
	function element(parent, text) {
		return {
			ownerDocument, text, children: [],
			get lastElementChild() { return this.children.at(-1); },
			appendChild(child) { child.remove(); this.children.push(child); },
			createDiv() { const child = element(this); this.children.push(child); return child; },
			createEl(_tag, options) { const child = element(this, options.text); this.children.push(child); return child; },
			remove() { if (parent) parent.children = parent.children.filter((child) => child !== this); },
			empty() { this.children = []; },
			setText(value) { this.text = value; }
		};
	}
	const books = Array.from({ length: 130 }, (_, id) => ({ bookId: String(id), year: id < 65 ? '2026' : '2025' }));
	const rendered = [];
	let filtered = books;
	Object.assign(view, {
		gridEl: element(), emptyStateEl: element(), viewMode: 'list',
		updateGenreFilter() {}, renderSummaryCard() {}, shouldGroupByYear: () => true,
		getFilteredBooks: () => filtered, getReadYear: (book) => book.year,
		renderBookCard(book) { rendered.push(book.bookId); }
	});
	view.renderBooks();
	assert.equal(rendered.length, 60);
	view.gridEl.lastElementChild.lastElementChild.onclick();
	assert.equal(rendered.length, 120);
	assert.deepEqual(view.gridEl.children.slice(0, 2).map((group) => group.children[0].text), ['2026 年', '2025 年']);
	filtered = books.slice(129);
	view.renderBooks();
	assert.equal(observers[0].disconnected, true);
	observers[0].callback([{ isIntersecting: true }]);
	assert.equal(rendered.length, 121);
	assert.equal(rendered.at(-1), '129');
});

test('shelf sync persists checkpoints, selectively fetches changed books, retries failures and honors force', async () => {
 const h = harness();
 const Sync = h.load('src/syncNotebooks.ts').default;
 const { settingsStore } = h.load('src/settings.ts');
 const shelf = ['a','b','c'].map(bookId=>({bookId,title:bookId,finishReading:0,readUpdateTime:1}));
 const notes = [{bookId:'a',sort:8,noteCount:2,reviewCount:1}];
 let overview=0, queried=[], details=[], fail, clock=100;
 let pluginVersion = '3.5.1';
 const files=new Map(), disk=new Map();
 const api={
   getShelf:async()=>{overview++;return {books:shelf};},
   getReadingNotebooks:async()=>{overview++;return notes;},
   getReadingProgress:async id=>{queried.push(id);return {book:{progress:id==='c'?0:33}};}
 };
 const fm={getNotebookFiles:async()=>Array.from(files.values(), file=>({bookId:file.basename,file}))};
 const vault={adapter:{exists:async p=>disk.has(p),read:async p=>disk.get(p),write:async(p,s)=>disk.set(p,s)},
   getAbstractFileByPath:p=>Array.from(files.values()).find(f=>f.path===p)};
 async function run(force=false){
   overview=0;queried=[];details=[];
   // New instance on every run also exercises persistence across plugin reloads.
   const sync=new Sync(fm,api,vault,'plugin',pluginVersion);
   sync.convertToNotebook=async m=>{details.push(m.bookId);if(fail===m.bookId)throw Error('transient');return {metaData:m};};
   sync.saveNotebook=async n=>{const id=n.metaData.bookId;
     if(files.has(id))return null;
     files.set(id,{path:id+'.md',basename:id,stat:{mtime:++clock}});return id+'.md';
   };
   const catalogs=[];
   await sync.syncNotebooks(force,'2026-11-10',undefined,books=>catalogs.push(books.map(b=>b.bookId)));
   assert.equal(overview,2);assert.equal(catalogs.length,1);assert.equal(catalogs[0].join(','),'a,b');
   return [queried.join(','),details.join(',')];
 }
 assert.deepEqual(await run(),['a,b,c','a,b']);
 assert.deepEqual(await run(),['','']);
 pluginVersion = '3.5.2';
 assert.deepEqual(await run(),['',''], 'a UI-only plugin upgrade must preserve sync checkpoints');
 const builtIn = h.load('src/settings.ts').BUILT_IN_THEMES[0];
 const originalTemplate = builtIn.template;
 builtIn.template = originalTemplate.replace(/\r?\n/g, originalTemplate.includes('\r\n') ? '\n' : '\r\n');
 assert.deepEqual(await run(),['',''], 'switching build platforms should reuse the saved index');
 builtIn.template = originalTemplate;
 // The post-sync bookshelf refresh and a fresh panel must not acknowledge new changes.
 const reader = new Sync(fm,api,vault,'plugin');
 queried=[]; await reader.getBookshelfCatalog(); assert.deepEqual(queried,[]);
 notes[0].sort++; // An edited note, but counts are unchanged.
 await reader.getBookshelfCatalog();assert.deepEqual(queried,['a']);
 assert.deepEqual(await run(),['a','a']);
 shelf[1].readUpdateTime++;fail='b';
 assert.deepEqual(await run(),['b','b']);fail=undefined;
 assert.deepEqual(await run(),['b','b']);
 files.delete('a');
 assert.deepEqual(await run(),['a','a']);
 files.get('b').stat.mtime++; assert.deepEqual(await run(),['b','b']);
 settingsStore.actions.setRemoveParens(true);
 assert.deepEqual(await run(),['a,b,c','a,b']);
 assert.deepEqual(await run(true),['a,b,c','a,b']);
 delete shelf[1].readUpdateTime;
 assert.deepEqual(await run(),['b','b']);
 assert.deepEqual(await run(),['b','']); // Unknown timestamp: recheck progress.
 settingsStore.actions.setWereadApiKey('different-account');
 assert.deepEqual(await run(),['a,b,c','a,b']);
 settingsStore.actions.setNoteBlacklist('a'); notes[0].sort++;
 assert.deepEqual(await run(),['a,b','']);
 assert.deepEqual(await run(),['b','']);
 settingsStore.actions.setNoteBlacklist('');
 assert.deepEqual(await run(),['b','a']); // Prior exclusion never acknowledged content sync.

});

test('compatible release indexes migrate without losing output or account checks', async () => {
 const h = harness();
 const { SyncIndex } = h.load('src/syncIndex.ts');
 const { settingsStore } = h.load('src/settings.ts');
 const { get } = require('svelte/store');
 const { SHA256 } = require('crypto-js');
 settingsStore.actions.setSyncPopularHighlightsToggle(true);
 const settings = get(settingsStore);
 // Capture the persisted hash contract used by the released 3.4.3 and 3.5.1 builds.
 const releasedKey = (version, newline) => SHA256(JSON.stringify([
  version, settings.userVid, settings.wereadApiKey,
  settings.cookies.find(cookie => cookie.name === 'wr_vid')?.value,
  settings.noteLocation, settings.activeThemeId,
  settings.themes.map(theme => theme.isBuiltIn
   ? {...theme, template: theme.template.replace(/\r?\n/g, newline)} : theme),
  settings.template, settings.trimBlocks, settings.removeParens,
  settings.removeParensWhitelist, settings.convertTags, settings.filterInlineImages,
  settings.showEmptyChapterTitleToggle, settings.saveReadingInfoToggle,
  settings.syncPopularHighlightsToggle, settings.popularHighlightsCacheTtl,
  settings.fileNameType, settings.subFolderType
 ])).toString();
 const file = {path:'book.md', stat:{mtime:100}};
 const files = [{bookId:'book', file}];
 const stamp = {revision:'remote-revision', checked:Date.now(), included:true, path:file.path, mtime:100};
 let raw;
 let writes = 0;
 const vault = {adapter:{
  exists:async () => true,
  read:async () => raw,
  write:async (_path, value) => {raw = value; writes++;}
 }};
 const open = (force = false) => SyncIndex.open(vault, 'plugin', '3.5.2', files, force);
 const lookup = index => index.lookup('book', stamp.revision);
 for (const version of ['3.4.3', '3.5.1', 1]) {
  for (const newline of version === 1 ? ['\n'] : ['\n', '\r\n']) {
   raw = JSON.stringify({key:releasedKey(version, newline), books:[['book', stamp]]});
   const original = raw;
   const before = writes;
   const index = await open();
   assert.equal(lookup(index), true, 'compatible release reuses the checkpoint');
   assert.equal(raw, original, 'opening and inspecting an index never rewrites it');
   assert.equal(writes, before);
   await index.persist();
   assert.notEqual(JSON.parse(raw).key, JSON.parse(original).key);
   assert.deepEqual(JSON.parse(raw).books, [['book', stamp]], 'migration keeps the original check time');
   assert.equal(lookup(await open()), true, 'the stable format key survives reopening');
  }
 }
 const stable = raw;
 const originalApiKey = settings.wereadApiKey;
 const originalRemoveParens = settings.removeParens;
 settingsStore.actions.setWereadApiKey('another-account');
 assert.equal(lookup(await open()), undefined, 'legacy compatibility cannot cross accounts');
 settingsStore.actions.setWereadApiKey(originalApiKey);
 assert.equal(lookup(await open()), true);
 settingsStore.actions.setRemoveParens(!originalRemoveParens);
 assert.equal(lookup(await open()), undefined, 'output settings still invalidate checkpoints');
 settingsStore.actions.setRemoveParens(originalRemoveParens);
 assert.equal(lookup(await open()), true);
 assert.equal(lookup(await open(true)), undefined, 'force sync still bypasses the index');
 const expired = JSON.parse(stable);
 expired.books[0][1].checked = Date.now() - 8 * 86400000;
 raw = JSON.stringify(expired);
 assert.equal(lookup(await open()), true, 'age alone no longer invalidates a personal checkpoint');
 settings.popularHighlightsCacheTtl = 2;
 assert.equal(lookup(await open()), true, 'changing the community cache lifetime keeps the personal index');
 raw = JSON.stringify({key:releasedKey(2, '\n'), books:[['book', stamp]]});
 assert.equal(lookup(await open()), undefined, 'an incompatible output format is never migrated');
});

test('popular refresh batches expired books, reuses personal snapshots and keeps stale data on failure', async () => {
	const h = harness();
	const Sync = h.load('src/syncNotebooks.ts').default;
	const FileManager = h.load('src/fileManager.ts').default;
	const { settingsStore } = h.load('src/settings.ts');
	settingsStore.actions.setWereadApiKey('test-account');
	settingsStore.actions.setSyncPopularHighlightsToggle(true);
	settingsStore.actions.setEmptyChapterTitleToggle(true);
	const ids = ['101', '102', '103', '104', '105'];
	const shelf = ids.map(bookId => ({ bookId, title: bookId, finishReading: 1, readUpdateTime: 100 }));
	const files = new Map(ids.map(id => [id, { path: id + '.md', basename: id, stat: { mtime: 1 } }]));
	const disk = new Map([...files].map(([id, file]) => [file.path,
		'---\ndoc_type: weread-highlights-reviews\nbookId: "' + id + '"\n---\n' + legacy]));
	const personalCalls = [], popularCalls = [], writes = [];
	let newText = 'popular original';
	let failingBook;
	let editDuringRefresh;
	const adapter = {
		exists: async path => disk.has(path),
		read: async path => disk.get(path),
		write: async (path, raw) => disk.set(path, raw)
	};
	const vault = {
		adapter,
		createFolder: async path => disk.set(path, ''),
		getMarkdownFiles: () => [...files.values()],
		getAbstractFileByPath: path => [...files.values()].find(file => file.path === path),
		read: async file => disk.get(file.path),
		process: async (file, update) => {
			const text = update(disk.get(file.path));
			disk.set(file.path, text);
			file.stat.mtime++;
			writes.push(file.path);
			return text;
		}
	};
	const chapter = { chapterUid: 11, chapterIdx: 1, title: 'Chapter', level: 1 };
	const api = {
		getShelf: async () => ({ books: shelf }),
		getReadingNotebooks: async () => [],
		getReadingProgress: async id => {
			personalCalls.push(['progress', id]);
			return { book: { progress: 100, readingTime: 10 } };
		},
		getBook: async id => { personalCalls.push(['detail', id]); return { newRating: 80 }; },
		getNotebookHighlights: async id => { personalCalls.push(['highlights', id]); return { updated: [] }; },
		getNotebookReviews: async id => { personalCalls.push(['reviews', id]); return { reviews: [] }; },
		getChapters: async id => { personalCalls.push(['chapters', id]); return { data: [{ updated: [chapter] }] }; },
		getBestBookmarksBatch: async id => {
			popularCalls.push(id);
			if (id === editDuringRefresh) {
				const file = files.get(id);
				disk.set(file.path, disk.get(file.path).replace('我的原文', '同步期间编辑的原文'));
				file.stat.mtime++;
			}
			return id === failingBook ? new Map() : new Map([[11, [
				{ bookmarkId: 'popular', range: '1-2', markText: newText, totalCount: 5 }
			]]]);
		}
	};
	const metadata = { getFileCache: file => ({ frontmatter: yaml.load(disk.get(file.path).split('---')[1]) }) };
	const makeSync = () => new Sync(new FileManager(vault, metadata, {}), api, vault, 'plugin');
	let sync = makeSync();
	const run = async () => {
		personalCalls.length = popularCalls.length = writes.length = 0;
		return sync.syncNotebooks(false, '2026-11-10');
	};
	const readCache = id => JSON.parse(disk.get('.weread-cache/popular-' + id + '.json'));
	const writeCache = (id, cache) => disk.set('.weread-cache/popular-' + id + '.json', JSON.stringify(cache));
	for (const id of ids) writeCache(id, {
		bookId: id, cachedAt: Date.now(), ttl: 7, items: [], chapters: [chapter]
	});
	assert.equal(await run(), 5);
	assert.deepEqual(popularCalls, [], 'fresh legacy entries remain usable');
	assert.deepEqual(personalCalls.filter(([stage]) => stage === 'detail').map(([,id]) => id), ids);

	const expired = Date.now() - 8 * 86400000;
	for (const id of ids) writeCache(id, { ...readCache(id), cachedAt: expired });
	// Restart to prove the separate personal snapshots are durable.
	sync = makeSync();
	const oldIndex = JSON.parse(disk.get('plugin/sync-index-v1.json'));
	const count = await run();
	assert.equal(count, 3);
	assert.deepEqual(popularCalls, ids.slice(0, 3));
	assert.deepEqual(personalCalls, []);
	assert.equal(readCache(ids[3]).cachedAt, expired);
	assert(disk.get(ids[0] + '.md').includes(newText));
	assert(disk.get(ids[0] + '.md').includes('# 读书笔记\n我的原文\n## 我的分析\n\n'));
	const newIndex = JSON.parse(disk.get('plugin/sync-index-v1.json'));
	assert.equal(new Map(oldIndex.books).get(ids[0]).checked, new Map(newIndex.books).get(ids[0]).checked);
	assert.equal(await run(), 2);
	assert.deepEqual(popularCalls, ids.slice(3));
	assert.deepEqual(personalCalls, [], 'a popular-only write must not invalidate the personal checkpoint');

	// A fresh personal revision can reuse older popular content without advancing its cache clock.
	const originalCachedAt = readCache(ids[0]).cachedAt;
	shelf[0].readUpdateTime++;
	await run();
	assert.deepEqual(popularCalls, []);
	assert.equal(personalCalls.filter(([stage]) => stage === 'detail').length, 1);
	assert.equal(readCache(ids[0]).cachedAt, originalCachedAt);
	failingBook = ids[0];
	const originalMarkdown = disk.get(failingBook + '.md');
	writeCache(failingBook, { ...readCache(failingBook), cachedAt: expired });
	await run();
	assert.deepEqual(popularCalls, [failingBook]);
	assert.deepEqual(personalCalls, []);
	assert.deepEqual(writes, []);
	assert.equal(readCache(failingBook).cachedAt, expired);
	assert.equal(disk.get(failingBook + '.md'), originalMarkdown);
	failingBook = undefined;

	editDuringRefresh = ids[0];
	newText = 'popular after edit';
	const readIndex = id => new Map(JSON.parse(disk.get('plugin/sync-index-v1.json')).books).get(id);
	const oldMtime = readIndex(editDuringRefresh).mtime;
	assert.equal(await run(), 0);
	assert.deepEqual(writes, []);
	assert.equal(readCache(editDuringRefresh).cachedAt, expired);
	assert.equal(readIndex(editDuringRefresh).mtime, oldMtime);
	assert(disk.get(editDuringRefresh + '.md').includes('同步期间编辑的原文'));
	editDuringRefresh = undefined;
	assert.equal(await run(), 1);
	assert.deepEqual(personalCalls.filter(([stage]) => stage === 'detail').map(([, id]) => id), [ids[0]]);
	assert(disk.get(ids[0] + '.md').includes('同步期间编辑的原文'));

	// Old caches without a personal snapshot are upgraded at the same bounded pace.
	for (const id of ids) {
		const { personal, ...oldCache } = readCache(id);
		writeCache(id, { ...oldCache, cachedAt: expired });
	}
	newText = 'popular changed';
	assert.equal(await run(), 3);
	assert.equal(popularCalls.length, 3);
	assert.deepEqual(personalCalls.filter(([stage]) => stage === 'detail').map(([,id]) => id), popularCalls);
	assert.equal(await run(), 2);
	assert.equal(popularCalls.length, 2);
	assert.equal(await run(), 0);
	assert.deepEqual(popularCalls, []);
	assert.deepEqual(personalCalls, []);
});
