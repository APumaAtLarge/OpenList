import { createSignal } from "solid-js"
import type { FsListResp } from "~/types"
import { me } from "./user"

export type FolderData = FsListResp["data"]

interface Entry {
  data: FolderData
  at: number
  /** Filled by a hover prefetch and not shown yet. */
  prefetched: boolean
}

const maxEntries = 100
/** A prefetched listing younger than this is shown without revalidating. */
export const prefetchFreshMs = 10_000

const entries = new Map<string, Entry>()

/**
 * Pending folder navigation shown in the top progress bar.
 * "stale": the previous folder is still on screen; "revalidate": a cached
 * listing of the current folder is on screen and being refreshed.
 */
export const [listPending, setListPending] = createSignal<
  false | "stale" | "revalidate"
>(false)

export const dirCacheKey = (path: string, page?: number, size?: number) =>
  `${path}\n${me().username}\n${page ?? 1}\n${size ?? 0}`

// Store copies: Solid stores write UI state such as `selected` into the
// objects they are given.
export const getDirCache = (key: string) => {
  const entry = entries.get(key)
  if (!entry) return
  entries.delete(key)
  entries.set(key, entry)
  return { ...entry, data: structuredClone(entry.data) }
}

export const peekDirCache = (key: string) => entries.get(key)

export const setDirCache = (
  key: string,
  data: FolderData,
  prefetched = false,
) => {
  entries.delete(key)
  entries.set(key, { data: structuredClone(data), at: Date.now(), prefetched })
  if (entries.size > maxEntries) {
    entries.delete(entries.keys().next().value!)
  }
}

export const markDirCacheShown = (key: string) => {
  const entry = entries.get(key)
  if (entry) entry.prefetched = false
}

/** Drops every cached page of a folder. */
export const clearDirCache = (path: string) => {
  for (const key of entries.keys()) {
    if (key.startsWith(`${path}\n`)) entries.delete(key)
  }
}

export const sameListing = (a: FolderData, b: FolderData) =>
  JSON.stringify(a) === JSON.stringify(b)
