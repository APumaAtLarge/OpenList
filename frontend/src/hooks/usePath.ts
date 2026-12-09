import axios, { Canceler } from "axios"
import {
  appendObjs,
  password,
  ObjStore,
  State,
  getPagination,
  objStore,
  getHistoryKey,
  hasHistory,
  recoverHistory,
  clearHistory,
  me,
  shouldKeepState,
  clearDirCache,
  dirCacheKey,
  getDirCache,
  markDirCacheShown,
  peekDirCache,
  prefetchFreshMs,
  sameListing,
  setDirCache,
  setListPending,
} from "~/store"
import type { FolderData } from "~/store"
import {
  fsGet,
  fsList,
  handleRespWithoutNotify,
  log,
  notify,
  pathJoin,
} from "~/utils"
import { useFetch } from "./useFetch"
import { useRouter } from "./useRouter"

let first_fetch = true

let cancelObj: Canceler
let cancelList: Canceler

const IsDirRecord: Record<string, boolean> = {}
// bumped on every navigation, so stale responses don't clear the progress bar
let navSeq = 0
// folder (and page) whose listing is currently in the store
let shownPath: string | undefined
let shownPage: number | undefined

// The previous folder can stay on screen while the next one loads.
const canKeepView = () =>
  objStore.state === State.Folder && shownPath !== undefined

const prefetching = new Set<string>()
const maxPrefetches = 2

/** Loads the first page of a folder into the listing cache ahead of a click. */
export const prefetchFolder = (path: string) => {
  const pagination = getPagination()
  const size = pagination.type === "all" ? undefined : pagination.size
  const key = dirCacheKey(path, 1, size)
  const cached = peekDirCache(key)
  if (cached && Date.now() - cached.at < prefetchFreshMs) return
  if (prefetching.has(key) || prefetching.size >= maxPrefetches) return
  prefetching.add(key)
  fsList(path, password(), 1, size)
    .then((resp) => {
      if (resp.code !== 200) return
      IsDirRecord[path] = true
      setDirCache(key, resp.data, true)
    })
    .catch(() => {})
    .finally(() => prefetching.delete(key))
}
let globalPage = 1
export const getGlobalPage = () => {
  return globalPage
}
export const setGlobalPage = (page: number) => {
  globalPage = page
  // console.log("setGlobalPage", globalPage)
}
export const resetGlobalPage = () => {
  setGlobalPage(1)
}
export const usePath = () => {
  const { pathname, to, searchParams } = useRouter()
  const [, getObj] = useFetch((path: string) =>
    fsGet(
      path,
      password(),
      new axios.CancelToken((c) => {
        cancelObj = c
      }),
    ),
  )
  const pagination = getPagination()
  if (pagination.type === "pagination") {
    setGlobalPage(parseInt(searchParams["page"]) || 1)
  }
  const [, getObjs] = useFetch(
    (arg?: {
      path: string
      index?: number
      size?: number
      force?: boolean
    }) => {
      const page = {
        index: arg?.index,
        size: arg?.size,
      }
      // setSearchParams(page);
      return fsList(
        arg?.path,
        password(),
        page.index,
        page.size,
        arg?.force,
        new axios.CancelToken((c) => {
          cancelList = c
        }),
      )
    },
  )
  // set a path must be a dir
  const setPathAs = (path: string, dir = true, push = false) => {
    if (push) {
      path = pathJoin(pathname(), path)
    }
    if (dir) {
      IsDirRecord[path] = true
    } else {
      delete IsDirRecord[path]
    }
  }

  // record is second time password is wrong
  let retry_pass = false
  // handle pathname change
  // if confirm current path is dir, fetch List directly
  // if not, fetch get then determine if it is dir or file
  const handlePathChange = (
    path: string,
    index?: number,
    rp?: boolean,
    force?: boolean,
  ) => {
    cancelObj?.()
    cancelList?.()
    navSeq++
    setListPending(false)
    retry_pass = rp ?? false
    ObjStore.setErr("")
    if (hasHistory(path, index)) {
      log(`handle [${getHistoryKey(path, index)}] from history`)
      shownPath = path
      shownPage = index ?? 1
      return recoverHistory(path, index)
    } else if (IsDirRecord[path]) {
      log(`handle [${getHistoryKey(path, index)}] as folder`)
      return handleFolder(path, index, undefined, undefined, force)
    } else {
      log(`handle [${getHistoryKey(path, index)}] as obj`)
      return handleObj(path, index)
    }
  }

  // handle enter obj that don't know if it is dir or file
  const handleObj = async (path: string, index?: number) => {
    if (!shouldKeepState()) {
      if (canKeepView()) setListPending("stale")
      else ObjStore.setState(State.FetchingObj)
    }
    const resp = await getObj(path)
    handleRespWithoutNotify(
      resp,
      (data) => {
        ObjStore.setObj(data)
        ObjStore.setProvider(data.provider)
        if (data.is_dir) {
          setPathAs(path)
          handleFolder(path, index)
        } else {
          ObjStore.setReadme(data.readme)
          ObjStore.setHeader(data.header)
          ObjStore.setRelated(data.related ?? [])
          ObjStore.setRawUrl(data.raw_url)
          shownPath = undefined
          setListPending(false)
          shouldKeepState() || ObjStore.setState(State.File)
        }
      },
      handleErr,
    )
  }

  // change enter a folder or turn page or load more
  const handleFolder = async (
    path: string,
    index?: number,
    size?: number,
    append = false,
    force?: boolean,
    onlyList = false,
  ) => {
    if (!size) {
      size = pagination.size
    }
    if (size !== undefined && pagination.type === "all") {
      size = undefined
    }
    const seq = navSeq
    // a navigation (or refresh) to a folder, as opposed to paging in place
    const navigation = !append && !onlyList
    const key = dirCacheKey(path, index, size)
    const cached = navigation && !force ? getDirCache(key) : undefined
    if (cached) {
      applyFolder(path, cached.data, index, false, false)
      if (cached.prefetched && Date.now() - cached.at < prefetchFreshMs) {
        markDirCacheShown(key)
        return
      }
      setListPending("revalidate")
    } else if (!onlyList && !shouldKeepState()) {
      if (append) ObjStore.setState(State.FetchingMore)
      else if (canKeepView()) setListPending("stale")
      else ObjStore.setState(State.FetchingObjs)
    }
    const resp = await getObjs({ path, index, size, force })
    if (navigation && seq === navSeq) setListPending(false)
    handleRespWithoutNotify(
      resp,
      (data) => {
        if (navigation) {
          setDirCache(key, data)
          markDirCacheShown(key)
          if (cached && sameListing(cached.data, data)) return
        }
        applyFolder(path, data, index, append, onlyList)
      },
      onlyList
        ? (msg: string, code?: number) => {
            if (code !== 403) {
              handleErr(msg, code)
            }
          }
        : handleErr,
    )
  }

  const applyFolder = (
    path: string,
    data: FolderData,
    index: number | undefined,
    append: boolean,
    onlyList: boolean,
  ) => {
    setGlobalPage(index ?? 1)
    if (append) {
      appendObjs(data.content)
    } else {
      ObjStore.setObjs(data.content ?? [])
      ObjStore.setTotal(data.total)
    }
    if (onlyList) {
      return
    }
    ObjStore.setReadme(data.readme)
    ObjStore.setHeader(data.header)
    ObjStore.setWrite(data.write)
    ObjStore.setWriteContentBypass(data.write_content_bypass)
    ObjStore.setProvider(data.provider)
    ObjStore.setDirectUploadTools(data.direct_upload_tools)
    IsDirRecord[path] = true
    const page = index ?? 1
    if (!append && (shownPath !== path || shownPage !== page)) {
      // the old listing stayed on screen until now
      window.scrollTo({ top: 0 })
    }
    shownPath = path
    shownPage = page
    shouldKeepState() || ObjStore.setState(State.Folder)
  }

  const handleErr = (msg: string, code?: number) => {
    if (code !== -1) {
      // a cancelled request belongs to a superseded navigation
      shownPath = undefined
      setListPending(false)
    }
    const message = typeof msg === "string" ? msg : "Request failed"
    if (code === 403) {
      ObjStore.setState(State.NeedPassword)
      if (retry_pass) {
        notify.error(message)
      }
    } else {
      const basePath = me().base_path
      if (
        first_fetch &&
        basePath != "/" &&
        pathname().includes(basePath) &&
        message.endsWith("object not found")
      ) {
        first_fetch = false
        to(pathname().replace(basePath, ""))
        return
      }
      if (code === undefined || code >= 0) {
        ObjStore.setErr(message)
      }
    }
  }
  const loadMore = () => {
    return handleFolder(pathname(), globalPage + 1, undefined, true)
  }
  return {
    handlePathChange,
    handleFolder,
    setPathAs,
    refresh: async (retry_pass?: boolean, force?: boolean) => {
      const path = pathname()
      const scroll = window.scrollY
      clearHistory(path, globalPage)
      clearDirCache(path)
      if (
        pagination.type === "load_more" ||
        pagination.type === "auto_load_more"
      ) {
        const page = globalPage
        resetGlobalPage()
        await handlePathChange(path, globalPage, retry_pass, force)
        while (globalPage < page) {
          await loadMore()
        }
      } else {
        await handlePathChange(path, globalPage, retry_pass, force)
      }
      window.scroll({ top: scroll, behavior: "smooth" })
    },
    loadMore,
    allLoaded: () => globalPage >= Math.ceil(objStore.total / pagination.size),
  }
}
