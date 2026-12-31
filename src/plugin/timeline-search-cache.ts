import type { EpochPlugin } from '../main'
import { editorQuietDelay } from './editor-activity'

type ParsedJsonResult<T = unknown> = {
	value: T | null
	salvaged: boolean
	prefixLen: number
}

type TimelineSearchCacheRuntime = EpochPlugin & {
	__timelineSearchCacheDiskLoaded?: boolean
	__timelineSearchCacheDiskPayload?: string
	__timelineSearchCacheLastPayload?: string
	__timelineSearchCacheDirty?: boolean
	__timelineSearchCacheWritePromise?: Promise<void> | null
	__timelineSearchCacheSaveTimer?: number | null
	__timelineSearchIndexVersion?: number
}

function getRuntime(plugin: EpochPlugin): TimelineSearchCacheRuntime {
	return plugin
}

function parseJsonBestEffort<T = unknown>(raw: unknown, maxPrefixLen = 64): ParsedJsonResult<T> {
	const input = (() => {
		if (typeof raw === 'string') return raw
		if (raw == null) return ''
		if (typeof raw === 'number' || typeof raw === 'boolean' || typeof raw === 'bigint') return String(raw)
		return ''
	})()
	if (!input) return { value: null, salvaged: false, prefixLen: 0 }

	let s = input
	try {
		s = s.replace(/^\uFEFF/, '')
	} catch {
		// ignore
	}

	const trimmed = (() => {
		try {
			return s.trimStart()
		} catch {
			return s
		}
	})()

	try {
		return { value: JSON.parse(trimmed) as T, salvaged: trimmed !== input, prefixLen: 0 }
	} catch {
		// ignore
	}

	try {
		const m = trimmed.match(/[[{]/)
		const idx = m ? trimmed.indexOf(m[0]) : -1
		if (idx > 0 && idx <= Math.max(0, Number(maxPrefixLen) || 0)) {
			const candidate = trimmed.slice(idx)
			return { value: JSON.parse(candidate) as T, salvaged: true, prefixLen: idx }
		}
	} catch {
		// ignore
	}

	return { value: null, salvaged: false, prefixLen: 0 }
}

const CACHE_FILENAME = 'epochgram-search.json'

function normalizeCachePayloadString(raw: string): string {
	try {
		return String(raw ?? '').replace(/^\uFEFF/, '').trim()
	} catch {
		return ''
	}
}

function getCachePath(plugin: EpochPlugin): string {
	if (plugin.timelineSearchFilePath) return plugin.timelineSearchFilePath
	const dir = String(plugin.app.vault.configDir || '').replace(/\\/g, '/').replace(/\/+$/g, '')
	if (!dir) return CACHE_FILENAME
	return `${dir}/${CACHE_FILENAME}`
}

export async function loadTimelineSearchCache(plugin: EpochPlugin): Promise<boolean> {
	try {
		const runtime = getRuntime(plugin)
		const adapter = plugin.app.vault.adapter
		const index = plugin.timelineSearchIndex
		const tryLoad = async (p: string): Promise<boolean> => {
			if (!p) return false
			const exists = await adapter.exists(p)
			if (!exists) return false
			const raw = await adapter.read(p)
			if (!raw || plugin.timelineSearchIndex !== index) return false
			const parsed = parseJsonBestEffort<unknown>(raw, 64)
			if (!parsed.value) return false
			let payload: unknown = parsed.value
			if (typeof payload === 'string') {
				try {
					payload = JSON.parse(payload)
				} catch {
					// ignore
				}
			}
			const ok = index.loadSerialized(payload)
			if (!ok) {
				// If the cache is structurally incompatible/corrupted, delete it so the next rebuild
				// can persist a clean cache instead of failing to hydrate every startup.
				try {
					await adapter.remove(p)
				} catch {
					// ignore
				}
			}
			if (plugin.timelineSearchIndex !== index) return false
			try {
				const normalizedDisk = typeof raw === 'string' ? normalizeCachePayloadString(raw) : ''
				runtime.__timelineSearchCacheDiskLoaded = true
				runtime.__timelineSearchCacheDiskPayload = normalizedDisk
				runtime.__timelineSearchCacheLastPayload = normalizedDisk
				runtime.__timelineSearchCacheDirty = false
			} catch {
				// ignore
			}
			return ok
		}
		const primary = getCachePath(plugin)
		return await tryLoad(primary)
	} catch {
		return false
	}
}

export async function saveTimelineSearchCache(plugin: EpochPlugin, background = false): Promise<void> {
	const runtime = getRuntime(plugin)
	const index = plugin.timelineSearchIndex
	const p = getCachePath(plugin)
	const run = async () => {
		try {
			if (plugin.timelineSearchIndex !== index) return
			try {
				if (runtime.__timelineSearchCacheDirty !== true) return
			} catch {
				// ignore
			}

			if (background) {
				if (plugin.indexLoadPromise || plugin.indexReady === false) return
				const quietDelay = editorQuietDelay(plugin)
				if (quietDelay > 0) {
					scheduleTimelineSearchCacheSave(plugin, quietDelay)
					return
				}
			}
			const version = runtime.__timelineSearchIndexVersion
			const isCurrent = () => plugin.timelineSearchIndex === index && runtime.__timelineSearchIndexVersion === version
			let payload: string | null
			if (typeof index.serializeCache === 'function') {
				payload = await index.serializeCache(isCurrent)
			} else {
				const serialized = index.serialize()
				payload = typeof serialized === 'string' ? normalizeCachePayloadString(serialized) : JSON.stringify(serialized)
			}
			if (!payload || !isCurrent()) return

			try {
				const last = String(runtime.__timelineSearchCacheLastPayload ?? '')
				if (last && last === payload) {
					runtime.__timelineSearchCacheDirty = false
					return
				}
			} catch {
				// ignore
			}

			const adapter = plugin.app.vault.adapter
			let disk: string | null = null
			try {
				const cached = runtime.__timelineSearchCacheDiskPayload
				if (typeof cached === 'string') {
					disk = cached
				} else if (runtime.__timelineSearchCacheDiskLoaded === true) {
					disk = null
				} else {
					runtime.__timelineSearchCacheDiskLoaded = true
					if (p) {
						try {
							if (await adapter.exists(p)) {
								const rawDisk = await adapter.read(p)
								if (plugin.timelineSearchIndex !== index) return
								disk = typeof rawDisk === 'string' ? normalizeCachePayloadString(rawDisk) : ''
								runtime.__timelineSearchCacheDiskPayload = disk
							}
						} catch {
							// ignore
						}
					}
				}
			} catch {
				// ignore
			}

			if (!isCurrent()) return
			try {
				if (typeof disk === 'string' && disk === payload) {
					runtime.__timelineSearchCacheLastPayload = payload
					if (runtime.__timelineSearchIndexVersion === version) runtime.__timelineSearchCacheDirty = false
					return
				}
			} catch {
				// ignore
			}

			await adapter.write(p, payload)
			if (plugin.timelineSearchIndex !== index) return
			try {
				runtime.__timelineSearchCacheLastPayload = payload
				runtime.__timelineSearchCacheDiskPayload = payload
				runtime.__timelineSearchCacheDiskLoaded = true
				if (runtime.__timelineSearchIndexVersion === version) runtime.__timelineSearchCacheDirty = false
			} catch {
				// ignore
			}
		} catch {
			// ignore
		}
	}
	try {
		const prior: Promise<void> =
			runtime.__timelineSearchCacheWritePromise instanceof Promise
				? runtime.__timelineSearchCacheWritePromise
				: Promise.resolve()
		const next = prior.then(run, run)
		runtime.__timelineSearchCacheWritePromise = next
		await next
	} catch {
		try {
			await run()
		} catch {
			// ignore
		}
	}
}

export function scheduleTimelineSearchCacheSave(plugin: EpochPlugin, delayMs = 1000): void {
	const runtime = getRuntime(plugin)
	try {
		const prior = runtime.__timelineSearchCacheSaveTimer
		if (prior != null) {
			try {
				window.clearTimeout(prior)
			} catch {
				// ignore
			}
		}
	} catch {
		// ignore
	}
	try {
		try {
			if (runtime.__timelineSearchCacheDirty !== true) return
		} catch {
			// ignore
		}

		runtime.__timelineSearchCacheSaveTimer = window.setTimeout(() => {
			try {
				runtime.__timelineSearchCacheSaveTimer = null
			} catch {
				// ignore
			}
			try {
				void saveTimelineSearchCache(plugin, true)
			} catch {
				// ignore
			}
		}, Math.max(0, Number(delayMs) || 0))
	} catch {
		// ignore
	}
}

export function bumpTimelineSearchIndexVersion(plugin: EpochPlugin): void {
	try {
		const runtime = getRuntime(plugin)
		runtime.__timelineSearchIndexVersion = Number(runtime.__timelineSearchIndexVersion ?? 0) + 1
	} catch {
		// ignore
	}
}

export function markTimelineSearchIndexDirty(plugin: EpochPlugin): void {
	try {
		const runtime = getRuntime(plugin)
		runtime.__timelineSearchCacheDirty = true
	} catch {
		// ignore
	}
	bumpTimelineSearchIndexVersion(plugin)
}

export function resetTimelineSearchCacheState(plugin: EpochPlugin): void {
	const runtime = getRuntime(plugin)
	const timer = runtime.__timelineSearchCacheSaveTimer
	if (timer != null) window.clearTimeout(timer)
	runtime.__timelineSearchCacheSaveTimer = null
	runtime.__timelineSearchCacheDiskLoaded = false
	runtime.__timelineSearchCacheDiskPayload = undefined
	runtime.__timelineSearchCacheLastPayload = undefined
	runtime.__timelineSearchCacheDirty = false
	bumpTimelineSearchIndexVersion(plugin)
}

export async function deleteTimelineSearchCache(plugin: EpochPlugin): Promise<void> {
	try {
		const runtime = getRuntime(plugin)
		const p = getCachePath(plugin)
		const index = plugin.timelineSearchIndex
		resetTimelineSearchCacheState(plugin)
		try {
			const prior = runtime.__timelineSearchCacheWritePromise
			if (prior && typeof prior.then === 'function') {
				await prior.catch(() => {})
			}
			if (plugin.timelineSearchIndex === index) runtime.__timelineSearchCacheWritePromise = null
		} catch {
			// ignore
		}
		const adapter = plugin.app.vault.adapter
		if (p) {
			try {
				const exists = await adapter.exists(p)
				if (exists) {
					await adapter.remove(p)
				}
			} catch {
				// ignore
			}
		}
	} catch {
		// ignore
	}
}
