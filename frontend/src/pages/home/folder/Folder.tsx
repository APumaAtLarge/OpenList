import {
  lazy,
  createEffect,
  createMemo,
  onCleanup,
  Switch,
  Match,
  on,
} from "solid-js"
import { layout } from "~/store"
import { ContextMenu } from "./context-menu"
import { Pager } from "./Pager"
import { useLink, useRouter, useT } from "~/hooks"
import { objStore, local } from "~/store"
import { bus } from "~/utils"
import {
  isGalleryImage,
  isPsd,
  loadPsdPreview,
  psdErrorKey,
  psdPlaceholder,
} from "~/utils/psd"
import { cachedPsdThumbnail } from "~/utils/psd_thumb"
import lightGallery from "lightgallery"
import lgThumbnail from "lightgallery/plugins/thumbnail"
import lgZoom from "lightgallery/plugins/zoom"
import lgRotate from "lightgallery/plugins/rotate"
import lgAutoplay from "lightgallery/plugins/autoplay"
import lgFullscreen from "lightgallery/plugins/fullscreen"
import "lightgallery/css/lightgallery-bundle.css"
import { LightGallery } from "lightgallery/lightgallery"
import type { AfterSlideDetail } from "lightgallery/lg-events"
import { Search } from "./Search"
import { psdThumbnailKey } from "./helper"

const ListLayout = lazy(() => import("./List"))
const GridLayout = lazy(() => import("./Grid"))
const ImageLayout = lazy(() => import("./Images"))

function galleryCaption(name: string, message?: string) {
  const heading = document.createElement("h4")
  heading.textContent = name
  if (!message) return heading.outerHTML
  const status = document.createElement("p")
  status.textContent = message
  status.setAttribute("role", "status")
  return heading.outerHTML + status.outerHTML
}

const Folder = () => {
  const t = useT()
  const { rawLink, forceProxyLink } = useLink()
  const { pathname } = useRouter()
  const images = createMemo(() => objStore.objs.filter(isGalleryImage))

  let dynamicGallery: LightGallery | undefined
  let disposeGallery: (() => void) | undefined
  const initGallery = () => {
    const host = document.createElement("div")
    const items = images().map((obj) => {
      const psd = isPsd(obj.name)
      const original = rawLink(obj, true)
      const thumb =
        obj.thumb ||
        (psd
          ? cachedPsdThumbnail(psdThumbnailKey(pathname(), obj)) ||
            psdPlaceholder
          : original)
      const src = psd ? thumb : original
      const caption = galleryCaption(obj.name)
      return { obj, psd, original, src, thumb, caption }
    })
    const gallery = lightGallery(host, {
      addClass: "lightgallery-container",
      dynamic: true,
      thumbnail: local["show_gallery_thumbnails"] === "visible",
      plugins: [lgZoom, lgThumbnail, lgRotate, lgAutoplay, lgFullscreen],
      dynamicEl: items.map(({ src, thumb, psd, original, caption, obj }) => ({
        src,
        thumb,
        subHtml: psd
          ? galleryCaption(obj.name, t("home.preview.psd_loading"))
          : caption,
        downloadUrl: psd ? original : undefined,
      })),
    })
    dynamicGallery = gallery

    let request: AbortController | undefined
    let preview: { index: number; url: string } | undefined
    let open = false
    const clearSlideImage = (index: number) => {
      const slide = gallery.getSlideItem(index)
      slide.find(".lg-img-wrap").remove()
      slide.removeClass("lg-loaded lg-complete lg-complete_")
    }
    const releasePreview = () => {
      if (!preview) return
      const { index, url } = preview
      preview = undefined
      gallery.galleryItems[index].src = items[index].src
      clearSlideImage(index)
      URL.revokeObjectURL(url)
    }

    host.addEventListener("lgBeforeOpen", () => {
      open = true
    })
    host.addEventListener("lgBeforeSlide", () => request?.abort())
    host.addEventListener("lgAfterSlide", async (event) => {
      const { index } = (event as CustomEvent<AfterSlideDetail>).detail
      if (!open || dynamicGallery !== gallery) return
      releasePreview()
      const item = items[index]
      if (!item.psd) return

      const slide = gallery.galleryItems[index]
      const controller = new AbortController()
      request = controller
      const { signal } = controller
      slide.subHtml = galleryCaption(
        item.obj.name,
        t("home.preview.psd_loading"),
      )
      gallery.addHtml(index)
      try {
        const blob = await loadPsdPreview(
          item.original,
          item.obj.size,
          signal,
          forceProxyLink(item.obj),
        )
        if (signal.aborted) return
        const url = URL.createObjectURL(blob)
        preview = { index, url }
        slide.src = url
        slide.subHtml = item.caption
        clearSlideImage(index)
        gallery.loadContent(index, false)
        gallery.addHtml(index)
      } catch (error) {
        if (signal.aborted) return
        slide.subHtml = galleryCaption(
          item.obj.name,
          t(`home.preview.${psdErrorKey(error)}`),
        )
        gallery.addHtml(index)
      }
    })
    host.addEventListener("lgBeforeClose", () => {
      open = false
      request?.abort()
    })
    host.addEventListener("lgAfterClose", releasePreview)
    disposeGallery = () => {
      request?.abort()
      releasePreview()
      dynamicGallery = undefined
      gallery.destroy()
    }
  }
  createEffect(
    on([images, () => local["show_gallery_thumbnails"]], () => {
      disposeGallery?.()
      disposeGallery = undefined
    }),
  )
  bus.on("gallery", (name) => {
    const index = images().findIndex((obj) => obj.name === name)
    if (index === -1) return
    if (!dynamicGallery) {
      initGallery()
    }
    dynamicGallery?.openGallery(index)
  })
  onCleanup(() => {
    bus.off("gallery")
    disposeGallery?.()
  })
  return (
    <>
      <Switch>
        <Match when={layout() === "list"}>
          <ListLayout />
        </Match>
        <Match when={layout() === "grid"}>
          <GridLayout />
        </Match>
        <Match when={layout() === "image"}>
          <ImageLayout images={images()} />
        </Match>
      </Switch>
      <Pager />
      <Search />
      <ContextMenu />
    </>
  )
}

export default Folder
