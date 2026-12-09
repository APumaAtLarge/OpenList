import { Checkbox, hope } from "@hope-ui/solid"
import { createEffect, createSignal, onCleanup } from "solid-js"
import { useContextMenu } from "solid-contextmenu"
import SelectionArea from "@viselect/vanilla"
import {
  checkboxOpen,
  haveSelected,
  local,
  objStore,
  oneChecked,
  selectAll,
  selectedObjs,
  selectIndex,
} from "~/store"
import { isMobile } from "~/utils/compatibility"
import { Obj, StoreObj } from "~/types"
import { prefetchFolder, useLink, useRouter } from "~/hooks"
import { pathJoin } from "~/utils"
import { isPsd } from "~/utils/psd"
import { cachedPsdThumbnail, loadPsdThumbnail } from "~/utils/psd_thumb"

let selectedCache: StoreObj[] | null = null

export const psdThumbnailKey = (dir: string, obj: Obj) =>
  `${dir}\n${obj.name}\n${obj.size}\n${obj.modified}`

/**
 * Thumbnail URL for an object: the driver's `thumb`, or for a PSD the JPEG
 * embedded in the file, read once the element bound with `observe` is visible.
 */
export const usePsdThumbnail = (obj: () => Obj) => {
  const { pathname } = useRouter()
  const { rawLink, forceProxyLink } = useLink()
  const needsEmbedded = () => !obj().thumb && !obj().is_dir && isPsd(obj().name)
  const key = () => psdThumbnailKey(pathname(), obj())
  const [embedded, setEmbedded] = createSignal(
    needsEmbedded() ? cachedPsdThumbnail(key()) : undefined,
  )
  let observer: IntersectionObserver | undefined
  onCleanup(() => observer?.disconnect())
  const observe = (el: Element) => {
    if (!needsEmbedded() || embedded()) return
    observer = new IntersectionObserver(
      (entries) => {
        if (!entries.some((entry) => entry.isIntersecting)) return
        observer?.disconnect()
        const target = obj()
        loadPsdThumbnail(
          key(),
          [rawLink(target), forceProxyLink(target)].filter(
            (url): url is string => !!url,
          ),
          target.size,
        ).then((url) => url && setEmbedded(url))
      },
      { rootMargin: "200px" },
    )
    observer.observe(el)
  }
  return { thumb: () => obj().thumb || embedded(), observe }
}

const prefetchDelayMs = 100

/** Prefetches a folder's listing while the pointer rests on its item. */
export const usePrefetchOnHover = (obj: () => Obj) => {
  const { pathname } = useRouter()
  let timer: number | undefined
  const cancel = () => window.clearTimeout(timer)
  onCleanup(cancel)
  return {
    onMouseEnter: () => {
      if (!obj().is_dir) return
      cancel()
      const path = pathJoin(pathname(), obj().name)
      timer = window.setTimeout(() => prefetchFolder(path), prefetchDelayMs)
    },
    onMouseLeave: cancel,
  }
}

export function useSelectWithMouse() {
  const isMouseSupported = () => !isMobile && checkboxOpen()
  const openWithDoubleClick = () =>
    isMouseSupported() && local["open_item_on_checkbox"] === "dblclick"
  const toggleWithClick = () =>
    isMouseSupported() &&
    local["open_item_on_checkbox"] === "disable_while_checked" &&
    haveSelected()

  const saveSelectionCache = () => {
    selectedCache = selectedObjs()
  }

  const restoreSelectionCache = () => {
    if (selectedCache === null) return false
    for (let i = 0; i < objStore.objs.length; ++i) {
      selectIndex(i, selectedCache.indexOf(objStore.objs[i]) >= 0)
    }
    return true
  }

  const clearSelectionCache = () => {
    selectedCache = null
  }

  const registerSelectContainer = () => {
    createEffect(() => {
      if (!isMouseSupported()) {
        const area = document.querySelector(".viselect-container")
        area?.addEventListener("mousedown", saveSelectionCache)
        onCleanup(() =>
          area?.removeEventListener("mousedown", saveSelectionCache),
        )
        return
      }
      const selection = new SelectionArea({
        selectionAreaClass: "viselect-selection-area",
        startAreas: [".viselect-container"],
        boundaries: [".viselect-container"],
        selectables: [".viselect-item"],
      })
      selection.on("beforestart", () => {
        saveSelectionCache()
        selection.clearSelection(true, true)
        selection.select(".viselect-item.selected", true)
      })
      selection.on("start", ({ event }) => {
        const ev = event as MouseEvent
        if (ev.type === "mousemove") {
          clearSelectionCache()
        }
        if (!ev.shiftKey && !ev.ctrlKey && !ev.metaKey) {
          selectAll(false)
          selection.clearSelection(true)
        }
      })
      selection.on(
        "move",
        ({
          store: {
            changed: { added, removed },
          },
        }) => {
          for (const el of added) {
            selectIndex(Number(el.getAttribute("data-index")), true)
          }
          for (const el of removed) {
            selectIndex(Number(el.getAttribute("data-index")), false)
          }
        },
      )
      onCleanup(() => selection.destroy())
    })
  }

  const { show } = useContextMenu({ id: 1 })

  const captureContentMenu = (e: MouseEvent) => {
    e.preventDefault()

    if (haveSelected() && !oneChecked()) {
      const $target = e.target as Element
      const $selectedItem = $target.closest(".viselect-item")
      const index = Number($selectedItem?.getAttribute("data-index"))

      const isClickOnContainer = Number.isNaN(index)
      const isClickOnSelectedItems = () => !!objStore.objs[index].selected
      if (isClickOnContainer || !isClickOnSelectedItems()) return

      e.stopPropagation()
      show(e, { props: objStore.obj })
    }
  }

  return {
    isMouseSupported,
    openWithDoubleClick,
    toggleWithClick,
    restoreSelectionCache,
    registerSelectContainer,
    captureContentMenu,
  }
}

export const ItemCheckbox = hope(Checkbox, {
  baseStyle: {
    // expand the range of click
    _before: {
      content: "",
      pos: "absolute",
      top: -10,
      right: -2,
      bottom: -10,
      left: -10,
    },
  },
})
