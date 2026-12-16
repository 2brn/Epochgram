import { Notice, Platform, TFile } from 'obsidian'
import { TimelineSearchIndex } from '../search/timeline-search-index'
import type { EpochPlugin } from '../main'
import { normalizeSnapshotValue } from '../indexer/snapshot-helpers'
import { frontmatterToIndexTokens, isLikelyTextFileExtension, stripYamlFrontmatterBlock } from '../utils'
import { deleteTimelineSearchCache, markTimelineSearchIndexDirty, saveTimelineSearchCache } from './timeline-search-cache'
import { clearEpochProgress, consumeCancelRequested, setEpochProgress } from './progress'
import { isUserEditingMarkdown } from './notice-utils'
import { msUntilEditorIdle } from './editor-idle'

type SearchPluginState = {
	__epochUnloaded?: boolean
	timelineSearchRebuildStartedAt?: number
	lastTimelineSearchProgressNoticeAt?: number
	__epochTimelineSearchFocusToken?: number
	__timelineSearchIndexVersion?: number
	__epochCancelRequestedAt?: { search?: unknown }
}

type ErrorLike = { code?: unknown; message?: unknown }

type IndexFileDataLike = {
	markColor?: unknown
	pinnedFile?: unknown
}

type FileCacheTagLike = { tag?: unknown }
type FileCacheLike = {
	tags?: FileCacheTagLike[]
	frontmatter?: { aliases?: unknown; [key: string]: unknown }
}
type IndexerWithFiles = { files?: Record<string, unknown> }

export interface SearchMethods {
	rebuildTimelineSearchIndex(options?: { background?: boolean; signal?: AbortSignal }): Promise<void>
	resetTimelineSearchIndex(): void
}

export const searchMethods: SearchMethods = {
	async rebuildTimelineSearchIndex(this: EpochPlugin, { background = false, signal } = {}): Promise<void> {
			const state = this as EpochPlugin & SearchPluginState
			const stopped = () => state.__epochUnloaded || signal?.aborted
			if (stopped() || state.timelineSearchRebuildStartedAt) return
			const requestedVersion = state.__timelineSearchIndexVersion ?? 0
			try {
				if (typeof state.timelineSearchRebuildStartedAt !== 'number' || !(state.timelineSearchRebuildStartedAt > 0)) {
					state.timelineSearchRebuildStartedAt = Date.now()
				}
			} catch {
				// ignore
			}

			const shouldShowSearchProgressNotice = (): boolean => {
				try {
					const state = this as EpochPlugin & SearchPluginState
					const last = typeof state.lastTimelineSearchProgressNoticeAt === 'number' ? state.lastTimelineSearchProgressNoticeAt : 0
					const minMs = Platform.isMobile ? 10000 : 1000
					if (Date.now() - last < minMs) return false
					state.lastTimelineSearchProgressNoticeAt = Date.now()
					return true
				} catch {
					return true
				}
			}

			const shouldAllowSearchProgressNotice = (): boolean => {
				try {
					const state = this as EpochPlugin & SearchPluginState
					const startedAt = Number(state.timelineSearchRebuildStartedAt ?? 0)
					if (!(Number.isFinite(startedAt) && startedAt > 0)) return true
					const graceMs = Platform.isMobile ? 10000 : 1000
					return Date.now() - startedAt >= graceMs
				} catch {
					return true
				}
			}

			const maybeShowProgress = (scanned: number, total: number) => {
				try {
					if (!shouldShowSearchProgressNotice()) return
					if (!shouldAllowSearchProgressNotice()) return
					if (isUserEditingMarkdown(this.app)) return
						const msgDesktop = `Search… ${scanned}/${Math.max(scanned, total)}`
					if (Platform.isDesktop) {
						setEpochProgress(this, 'search', msgDesktop)
					} else {
							new Notice(`Search… ${scanned}/${Math.max(scanned, total)}`, 900)
					}
				} catch {
					// ignore
				}
			}

			const isCancelledError = (e: unknown): boolean => {
				try {
					const err = e as ErrorLike
					const code = typeof err.code === 'string' ? err.code : ''
					const message = typeof err.message === 'string' ? err.message : ''
					return code === 'EPOCH_CANCELLED' || message === 'EPOCH_CANCELLED'
				} catch {
					return false
				}
			}

			try {

		try {
			await this.ensureIndexLoaded()
			await this.waitForExcludedSync()
		} catch {
			// ignore
		}

		const previousVersion = state.__timelineSearchIndexVersion ?? 0
		if (stopped() || background && previousVersion !== requestedVersion) return
		const previousSearch = this.timelineSearchIndex
		const rebuiltSearch = new TimelineSearchIndex()

		const paths: string[] = (() => {
			try {
				if (typeof this.indexer?.getIndexedPaths === 'function') {
					return this.indexer.getIndexedPaths()
				}
			} catch {
				// ignore
			}
			try {
				const filesAny = (this.indexer as unknown as IndexerWithFiles)?.files
				if (filesAny && typeof filesAny === 'object') return Object.keys(filesAny)
			} catch {
				// ignore
			}
			return []
		})()

		const coerceStringArray = (v: unknown): string[] => {
			if (!v) return []
			if (Array.isArray(v)) return v.map((x) => String(x ?? '').trim()).filter(Boolean)
			if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') {
				return [String(v).trim()].filter(Boolean)
			}
			return []
		}

		let sliceStarted = performance.now()
		const yieldBackgroundScan = async () => {
			// Yield to the event loop even if the vault serves reads from memory.
			do {
				await new Promise<void>(resolve => {
					const timer = window.setTimeout(resume, msUntilEditorIdle(this))
					function resume() {
						window.clearTimeout(timer)
						signal?.removeEventListener('abort', resume)
						resolve()
					}
					signal?.addEventListener('abort', resume, { once: true })
				})
				if (stopped()) return
				if (consumeCancelRequested(this, 'search')) throw new Error('EPOCH_CANCELLED')
			} while (msUntilEditorIdle(this) > 0)
			sliceStarted = performance.now()
		}

			let scanned = 0
			const total = paths.length
			for (const path of paths) {
				if (stopped()) return
				if (background && (msUntilEditorIdle(this) > 0 || scanned > 0 && scanned % 64 === 0 || performance.now() - sliceStarted >= 8)) await yieldBackgroundScan()
				if (stopped()) return
				scanned++
				if (Platform.isDesktop) {
					try {
						if (consumeCancelRequested(this, 'search')) {
							throw Object.assign(new Error('EPOCH_CANCELLED'), { code: 'EPOCH_CANCELLED' })
						}
					} catch (e: unknown) {
						const msg = typeof (e as { message?: unknown }).message === 'string' ? (e as { message: string }).message : ''
						if (msg === 'EPOCH_CANCELLED') throw e
					}
				}
				maybeShowProgress(scanned, total)

			const p = String(path || '')
			if (!p) continue

			const abs = this.app.vault.getAbstractFileByPath(p)
			if (!(abs instanceof TFile)) continue
			if (!this.shouldIndexFile(abs)) continue

			let content = ''
			try {
				if (isLikelyTextFileExtension(abs.extension)) {
					const raw = await this.app.vault.read(abs)
					if (stopped()) return
					content = stripYamlFrontmatterBlock(String(normalizeSnapshotValue(raw) ?? ''))
				}
			} catch {
				content = ''
			}

			const metaParts: string[] = []
			metaParts.push(`ext:${String(abs.extension || '')}`)
			try {
				const d: IndexFileDataLike | null =
					typeof this.indexer?.getFileIndexData === 'function'
						? this.indexer.getFileIndexData(p)
						: null
				const markColor = d?.markColor
				if (typeof markColor === 'number' && Number.isFinite(markColor)) metaParts.push(`mark:${markColor}`)
				if (d?.pinnedFile) metaParts.push('pinned')
			} catch {
				// ignore
			}
			try {
				const cache = this.app.metadataCache.getFileCache(abs) as FileCacheLike | null
				const tagsRaw: FileCacheTagLike[] = Array.isArray(cache?.tags) ? cache.tags : []
				for (const t of tagsRaw) {
					const tag = typeof t?.tag === 'string' ? t.tag.trim() : ''
					if (tag) metaParts.push(tag)
				}
				const fm = cache?.frontmatter
				for (const a of coerceStringArray(fm?.aliases)) {
					metaParts.push(`alias:${a}`)
				}
				for (const tok of frontmatterToIndexTokens(fm)) metaParts.push(tok)
			} catch {
				// ignore
			}

			try {
				rebuiltSearch.upsert({
					id: p,
					kind: 'file',
					path: p,
					basename: abs.basename ?? '',
					directory: abs.parent?.path ?? '',
					content,
					meta: metaParts.join(' ').trim()
				})
			} catch {
				// ignore
			}
		}

		if (!stopped() && background && msUntilEditorIdle(this) > 0) await yieldBackgroundScan()
		if (stopped()) return
		if (consumeCancelRequested(this, 'search')) throw new Error('EPOCH_CANCELLED')
		// Do not replace edits or a reset that happened while files were being read.
		if (this.timelineSearchIndex !== previousSearch || ((this as EpochPlugin & SearchPluginState).__timelineSearchIndexVersion ?? 0) !== previousVersion) return
		this.timelineSearchIndex = rebuiltSearch
		clearEpochProgress(this, 'search')
		try {
			markTimelineSearchIndexDirty(this)
		} catch {
			// ignore
		}
		try {
			await saveTimelineSearchCache(this)
		} catch {
			// ignore
		}

		if (stopped()) return
		try {
			// If a timeline search query is active, request the view to refocus the first matching
			// record after rebuild (same behavior as pressing Enter in the search modal).
			const state = this as EpochPlugin & SearchPluginState
			state.__epochTimelineSearchFocusToken = Number(state.__epochTimelineSearchFocusToken ?? 0) + 1
		} catch {
			// ignore
		}

			try {
				this.refreshEpochViews()
			} catch {
				// ignore
			}
			try {
				new Notice('Epochgram: Search index rebuilt', 1500)
			} catch {
				// ignore
			}
		} catch (e) {
			if (isCancelledError(e)) {
				try {
					new Notice('Canceled', 2500)
				} catch {
					// ignore
				}
				return
			}
			throw e
		} finally {
			try {
				if (Platform.isDesktop) {
					clearEpochProgress(this, 'search', 1500)
				}
			} catch {
				// ignore
			}
			try {
				delete (this as EpochPlugin & SearchPluginState).timelineSearchRebuildStartedAt
			} catch {
				// ignore
			}
			try {
				delete (this as EpochPlugin & SearchPluginState).__epochCancelRequestedAt?.search
			} catch {
				// ignore
			}
		}
	},

	resetTimelineSearchIndex(this: EpochPlugin): void {
		try {
			this.timelineSearchIndex?.clear?.()
		} catch {
			// ignore
		}
		try {
			void deleteTimelineSearchCache(this)
		} catch {
			// ignore
		}

		try {
			const state = this as EpochPlugin & SearchPluginState
			state.__timelineSearchIndexVersion = Number(state.__timelineSearchIndexVersion ?? 0) + 1
		} catch {
			// ignore
		}

		try {
			this.refreshEpochViews()
		} catch {
			// ignore
		}
		try {
			new Notice('Epochgram: Search index reset', 1500)
		} catch {
			// ignore
		}
	}
}
