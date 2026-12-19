import './editor.css'

import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import { EditorContent, useEditor } from '@tiptap/react'
import { TextSelection } from '@tiptap/pm/state'
import StarterKit from '@tiptap/starter-kit'
import Underline from '@tiptap/extension-underline'
import TextStyle from '@tiptap/extension-text-style'
import Color from '@tiptap/extension-color'
import Highlight from '@tiptap/extension-highlight'
import Link from '@tiptap/extension-link'
import Placeholder from '@tiptap/extension-placeholder'
import Table from '@tiptap/extension-table'
import TableRow from '@tiptap/extension-table-row'
import TableHeader from '@tiptap/extension-table-header'
import TableCell from '@tiptap/extension-table-cell'
import type {
  AssetUploadResult,
  Block,
  NoteEditorHandle,
  NoteEditorProps,
  PageFindMatch,
  TocItem,
} from '@/lib/types'
import { generateShortId } from '@/lib/utils'
import {
  EditorContextProvider,
  EditorLoadingProvider,
  EditorTocProvider,
  type EditorViewportSize,
} from './EditorContext'
import {
  blocksToTipTapDoc,
  extractTocItemsFromDoc,
  tipTapDocToBlocks,
  tocSignature,
} from './serializer'
import { looksLikeRichMarkdown, parseMarkdownToTipTapNodes } from './markdownParser'
import { insertPastedBlockNodes } from './pasteInsertion'
import { BlockIdExtension } from './extensions/blockId'
import { QuoteBlock } from './extensions/quoteBlock'
import { CalloutBlock } from './extensions/callout'
import {
  ToggleBlock,
  ToggleBody,
  ToggleHeading,
  ToggleSummary,
  collapseAllCollapsibles,
  expandAllCollapsibles,
  expandPathToBlockInEditor,
  hasCollapsedCollapsibles,
  toggleLazyRuntimeBridge,
} from './extensions/toggleBlocks'
import { InlineMath, MathBlock, mathEditorRuntimeConfig } from './extensions/math'
import { NbCodeBlock, codeBlockRuntimeConfig } from './extensions/codeBlock'
import { ImageBlock } from './extensions/imageBlock'
import { SubpageLinkBlock } from './extensions/subpageLink'
import { TocBlock } from './extensions/tocBlock'
import { HtmlEmbedBlock } from './extensions/htmlEmbed'
import {
  SmoothCaretExtension,
  refreshSmoothCaret,
  smoothCaretRuntimeConfig,
} from './extensions/smoothCaret'
import { BlockGapClickExtension } from './extensions/blockGapClick'
import {
  FindHighlightExtension,
  setFindHighlightState,
} from './extensions/findHighlight'
import { SlashCommandMenu } from './menus/SlashCommandMenu'
import { SelectionBubbleMenu } from './menus/SelectionBubbleMenu'
import { BlockGutterControls } from './menus/BlockGutterControls'
import { TableControls } from './menus/TableControls'

const AUTO_SAVE_DELAY_MS = 650
const RETRY_BACKOFF_MS = [1000, 2000, 4000, 8000, 16000] as const
const MAX_AUTO_RETRIES = 4

function isPermanentSaveError(errMsg: string): boolean {
  const lower = errMsg.toLowerCase()
  return (
    errMsg.includes('[PAGE_NOT_FOUND]') ||
    errMsg.includes('[STORE_CLOSED]') ||
    errMsg.includes('[VALIDATION_ERROR]') ||
    lower.includes('in trash') ||
    lower.includes('page not found') ||
    errMsg.includes('已在回收站')
  )
}

interface PendingImageAnchor {
  from: number
  to: number
  userSelectionUntouched: boolean
  afterAnchor?: PendingImageAnchor | null
}

interface RegisteredDraftFlusher {
  flush: () => boolean
  isPending?: () => boolean
}

export const NoteEditor = forwardRef<NoteEditorHandle, NoteEditorProps>(function NoteEditor(
  {
    page,
    blocks,
    allPages,
    config,
    resolvedTheme,
    findQuery = '',
    activeFindMatch = null,
    onSaveBlocks,
    onSaved,
    onConflictChange,
    onSaveErrorChange,
    onLoadChildBlocks,
    onUploadAsset,
    onGenerateHtmlTemplate,
    onNavigatePage,
    onCreateSubpage,
    onTocChange,
    onNotify,
  },
  ref
) {
  const rootRef = useRef<HTMLDivElement>(null)
  const surfaceRef = useRef<HTMLDivElement>(null)
  const imageInputRef = useRef<HTMLInputElement>(null)

  const [tocItems, setTocItems] = useState<TocItem[]>([])
  const [loadingBlockIds, setLoadingBlockIds] = useState<Set<string>>(() => new Set())
  const [viewportSize, setViewportSize] = useState<EditorViewportSize>({
    width: 960,
    height: 720,
  })

  // Mutable refs for stable callbacks & optimistic concurrency
  const pageIdRef = useRef(page.id)
  const pageVersionRef = useRef(page.version)
  const lastSavedVersionRef = useRef(page.version)
  const dirtyRef = useRef(false)
  const inFlightRef = useRef<Promise<boolean> | null>(null)
  const conflictVersionRef = useRef<number | null>(null)
  const lastPropBlocksRef = useRef(blocks)
  const mountedRef = useRef(true)
  const saveTimerRef = useRef<number | null>(null)
  const suppressSaveRef = useRef(false)
  const lastTocSigRef = useRef('')
  const findHighlightSeqRef = useRef(0)
  const pendingExternalBlocksRef = useRef<{ pageId: string; version: number; blocks: typeof blocks } | null>(null)
  const saveErrorRef = useRef<string | null>(null)
  const retryCountRef = useRef(0)
  const retryPausedRef = useRef(false)
  const lastNotifiedErrorRef = useRef<string | null>(null)
  const draftFlushersRef = useRef<Set<RegisteredDraftFlusher>>(new Set())
  const pendingImageAnchorsRef = useRef<PendingImageAnchor[]>([])
  const lastQueuedPasteAnchorRef = useRef<PendingImageAnchor | null>(null)
  const manualImageAnchorRef = useRef<PendingImageAnchor | null>(null)
  const imageInsertQueueRef = useRef<Promise<void>>(Promise.resolve())

  const configRef = useRef(config)
  configRef.current = config
  const allPagesRef = useRef(allPages)
  allPagesRef.current = allPages
  const onSaveBlocksRef = useRef(onSaveBlocks)
  onSaveBlocksRef.current = onSaveBlocks
  const onSavedRef = useRef(onSaved)
  onSavedRef.current = onSaved
  const onConflictChangeRef = useRef(onConflictChange)
  onConflictChangeRef.current = onConflictChange
  const onSaveErrorChangeRef = useRef(onSaveErrorChange)
  onSaveErrorChangeRef.current = onSaveErrorChange
  const onUploadAssetRef = useRef(onUploadAsset)
  onUploadAssetRef.current = onUploadAsset
  const onNavigatePageRef = useRef(onNavigatePage)
  onNavigatePageRef.current = onNavigatePage
  const onNotifyRef = useRef(onNotify)
  onNotifyRef.current = onNotify
  const onTocChangeRef = useRef(onTocChange)
  onTocChangeRef.current = onTocChange
  const onLoadChildBlocksRef = useRef(onLoadChildBlocks)
  onLoadChildBlocksRef.current = onLoadChildBlocks

  const setSaveError = useCallback((msg: string | null) => {
    if (saveErrorRef.current !== msg) {
      saveErrorRef.current = msg
      onSaveErrorChangeRef.current?.(msg)
    }
  }, [])

  const registerDraftFlusher = useCallback(
    (flusher: () => boolean, isPending?: () => boolean) => {
      const entry: RegisteredDraftFlusher = { flush: flusher, isPending }
      draftFlushersRef.current.add(entry)
      return () => {
        draftFlushersRef.current.delete(entry)
      }
    },
    []
  )

  const hasPendingNodeDrafts = useCallback((): boolean => {
    for (const entry of draftFlushersRef.current) {
      try {
        if (entry.isPending?.()) return true
      } catch {
        // ignore unmounted node view errors
      }
    }
    return false
  }, [])

  const flushNodeDrafts = useCallback((): boolean => {
    let flushedAny = false
    for (const entry of Array.from(draftFlushersRef.current)) {
      try {
        if (entry.flush()) flushedAny = true
      } catch {
        // ignore unmounted node view errors
      }
    }
    if (flushedAny) {
      dirtyRef.current = true
    }
    return flushedAny
  }, [])

  const enqueueImageUploadAndInsert = useCallback(
    (
      view: import('@tiptap/pm/view').EditorView,
      files: File[],
      anchor: PendingImageAnchor,
      successPrefix: string,
      failPrefix: string
    ) => {
      const originPageId = pageIdRef.current
      const uploadPromise = Promise.all(
        files.map(async (file) => {
          try {
            return { ok: true as const, res: await onUploadAssetRef.current(file) }
          } catch (err) {
            return { ok: false as const, err }
          }
        })
      )

      imageInsertQueueRef.current = imageInsertQueueRef.current
        .catch(() => {})
        .then(async () => {
          const results = await uploadPromise
          const removeAnchor = () => {
            const idx = pendingImageAnchorsRef.current.indexOf(anchor)
            if (idx !== -1) pendingImageAnchorsRef.current.splice(idx, 1)
            if (lastQueuedPasteAnchorRef.current === anchor) {
              lastQueuedPasteAnchorRef.current = null
            }
          }

          if (
            view.isDestroyed ||
            !mountedRef.current ||
            pageIdRef.current !== originPageId ||
            !view.editable
          ) {
            removeAnchor()
            return
          }

          const succeeded = results.filter(
            (r): r is { ok: true; res: AssetUploadResult } => r.ok
          )
          const failed = results.filter((r): r is { ok: false; err: unknown } => !r.ok)

          if (succeeded.length > 0) {
            const nodes = succeeded.map(({ res }) =>
              view.state.schema.nodes.imageBlock.create({
                blockId: generateShortId('blk'),
                assetHash: res.hash,
                src: res.url,
                widthPct: 100,
                caption: '',
              })
            )

            const docSize = view.state.doc.content.size
            const clampedFrom = Math.max(0, Math.min(anchor.from, docSize))
            const clampedTo = Math.max(clampedFrom, Math.min(anchor.to, docSize))
            const preserveSelection = !anchor.userSelectionUntouched
            const replaceRange =
              !preserveSelection && clampedTo > clampedFrom
                ? { from: clampedFrom, to: clampedTo }
                : null

            const tr = insertPastedBlockNodes(view.state, nodes, clampedFrom, {
              replaceRange,
              preserveSelection,
            })
            tr.setMeta('nbAsyncImageInsert', true)
            const insertedEnd = tr.getMeta('nbInsertedEnd') as number | undefined
            view.dispatch(preserveSelection ? tr : tr.scrollIntoView())

            // Chain any subsequent rapid paste queued directly after this anchor
            if (typeof insertedEnd === 'number') {
              for (const other of pendingImageAnchorsRef.current) {
                if (other.afterAnchor === anchor) {
                  other.from = insertedEnd
                  other.to = insertedEnd
                  other.afterAnchor = null
                }
              }
            }

            if (succeeded.length === 1) {
              onNotifyRef.current?.(`${successPrefix}（${succeeded[0].res.filename}）`, 'success')
            } else {
              onNotifyRef.current?.(`${successPrefix}（共 ${succeeded.length} 张）`, 'success')
            }
          }

          for (const item of failed) {
            onNotifyRef.current?.(
              `${failPrefix}：${item.err instanceof Error ? item.err.message : String(item.err)}`,
              'error'
            )
          }

          removeAnchor()
        })
    },
    []
  )

  const setBlockLoading = useCallback((blockId: string, loading: boolean) => {
    setLoadingBlockIds((prev) => {
      const next = new Set(prev)
      if (loading) next.add(blockId)
      else next.delete(blockId)
      return next
    })
  }, [])

  // Keep plugin runtime configs strictly synchronized with Settings
  useEffect(() => {
    smoothCaretRuntimeConfig.enabled = config.editor.smooth_caret_enabled
    smoothCaretRuntimeConfig.speed = config.editor.smooth_caret_speed
    smoothCaretRuntimeConfig.width = config.editor.smooth_caret_width
    smoothCaretRuntimeConfig.blink = config.editor.smooth_caret_blink
    smoothCaretRuntimeConfig.reducedMotion = config.appearance.reduced_motion

    mathEditorRuntimeConfig.autoPairMath = config.editor.auto_pair_math
    mathEditorRuntimeConfig.inlineMathShortcut = config.shortcuts.inline_math

    codeBlockRuntimeConfig.tabSize = config.editor.tab_size
    codeBlockRuntimeConfig.defaultLanguage = config.editor.default_code_language
    codeBlockRuntimeConfig.defaultLineNumbers = config.editor.code_show_line_numbers
    codeBlockRuntimeConfig.defaultWordWrap = config.editor.code_word_wrap
  }, [config])

  // Measure the enclosing scroll viewport (`<main>`) for responsive HTML Embed `viewport_pct`
  useEffect(() => {
    const el = rootRef.current
    if (!el) return
    const target = el.closest('main') ?? el.parentElement ?? el
    const updateSize = () => {
      const rect = target.getBoundingClientRect()
      if (rect.width > 0 && rect.height > 0) {
        setViewportSize((prev) =>
          Math.abs(prev.width - rect.width) < 2 && Math.abs(prev.height - rect.height) < 2
            ? prev
            : { width: Math.round(rect.width), height: Math.round(rect.height) }
        )
      }
    }
    updateSize()
    if (typeof ResizeObserver !== 'undefined') {
      const ro = new ResizeObserver(updateSize)
      ro.observe(target)
      return () => ro.disconnect()
    }
    window.addEventListener('resize', updateSize)
    return () => window.removeEventListener('resize', updateSize)
  }, [])

  const initialDoc = useMemo(() => blocksToTipTapDoc(blocks), [])

  const scheduleSaveRef = useRef<(delayMs?: number) => void>(() => {})

  const editor = useEditor({
    extensions: [
      StarterKit.configure({
        heading: { levels: [1, 2, 3, 4] },
        blockquote: false,
        codeBlock: false,
      }),
      BlockIdExtension,
      QuoteBlock,
      CalloutBlock,
      ToggleHeading,
      ToggleBlock,
      ToggleSummary,
      ToggleBody,
      InlineMath,
      MathBlock,
      NbCodeBlock,
      Table.configure({
        resizable: true,
        allowTableNodeSelection: true,
      }),
      TableRow,
      TableHeader,
      TableCell,
      ImageBlock,
      SubpageLinkBlock,
      TocBlock,
      HtmlEmbedBlock,
      Underline,
      TextStyle,
      Color,
      Highlight.configure({ multicolor: true }),
      Link.configure({
        openOnClick: false,
        autolink: true,
        linkOnPaste: true,
        isAllowedUri: (url, ctx) => {
          if (/^nb-page:\/\//i.test(url)) return true
          return ctx.defaultValidate(url)
        },
      }),
      Placeholder.configure({
        placeholder: ({ editor: ed, node, pos }) => {
          if (node.type.name === 'heading') return `标题 H${node.attrs.level ?? 1}`
          if (node.type.name === 'toggleSummary') {
            return node.attrs.level > 0 ? `可折叠标题 H${node.attrs.level}` : '折叠块标题…'
          }
          if (node.type.name === 'paragraph') {
            try {
              const $p = ed.state.doc.resolve(pos)
              for (let d = $p.depth; d >= 1; d--) {
                const ancName = $p.node(d).type.name
                if (ancName === 'tableCell' || ancName === 'tableHeader') {
                  return ''
                }
              }
            } catch {
              // ignore resolve failures
            }
            return '输入正文，键入 / 插入块或 $ 输入 LaTeX 公式…'
          }
          return ''
        },
        includeChildren: true,
      }),
      SmoothCaretExtension,
      BlockGapClickExtension,
      FindHighlightExtension,
    ],
    content: initialDoc,
    editorProps: {
      attributes: {
        class: 'nb-prosemirror',
        spellcheck: 'false',
      },
      handleClick(_view, _pos, event) {
        const target = event.target as HTMLElement | null
        const linkEl = target?.closest('a')
        if (!linkEl) return false
        const href = linkEl.getAttribute('href')?.trim()
        if (!href) return false

        // Internal NoteBook page link (`nb-page://<pageId>`): handle on normal click or Ctrl/Cmd+Click
        if (/^nb-page:\/\//i.test(href)) {
          event.preventDefault()
          const targetId = href.replace(/^nb-page:\/\//i, '').replace(/\/+$/, '').trim()
          const exists =
            Boolean(targetId) &&
            allPagesRef.current.some((p) => p.id === targetId && p.deleted_at === null)
          if (exists) {
            onNavigatePageRef.current(targetId)
          } else {
            onNotifyRef.current?.('目标页面不存在或已在回收站中', 'warning')
          }
          return true
        }

        // External links open on Ctrl/Cmd + Click
        if (event.ctrlKey || event.metaKey) {
          event.preventDefault()
          window.open(href, '_blank', 'noopener,noreferrer')
          return true
        }
        return false
      },
      handlePaste(view, event) {
        const dt = event.clipboardData
        if (!dt) return false

        // 1. Pasted screenshot / image file -> upload to asset_blobs & insert imageBlock in order
        const imageFiles: File[] = []
        for (const item of Array.from(dt.items)) {
          if (item.kind === 'file' && item.type.startsWith('image/')) {
            const f = item.getAsFile()
            if (f) imageFiles.push(f)
          }
        }
        if (imageFiles.length > 0) {
          if (!view.editable) return false
          event.preventDefault()
          const sel = view.state.selection
          const prevQueued = lastQueuedPasteAnchorRef.current
          const shouldChain =
            prevQueued !== null &&
            prevQueued.userSelectionUntouched &&
            pendingImageAnchorsRef.current.includes(prevQueued) &&
            sel.from === prevQueued.from &&
            sel.to === prevQueued.to
          const anchor: PendingImageAnchor = {
            from: sel.from,
            to: sel.to,
            userSelectionUntouched: true,
            afterAnchor: shouldChain ? prevQueued : null,
          }
          pendingImageAnchorsRef.current.push(anchor)
          lastQueuedPasteAnchorRef.current = anchor
          enqueueImageUploadAndInsert(
            view,
            imageFiles,
            anchor,
            '已粘贴并去重入库图片',
            '图片粘贴入库失败'
          )
          return true
        }

        // 2. Smart rich Markdown paste (AI equations, tables, code blocks, headings)
        if (!configRef.current.editor.smart_paste_markdown) return false
        const { $from } = view.state.selection
        if ($from.parent.type.name === 'codeBlock') return false
        if (dt.types.includes('vscode-editor-data')) return false

        const plain = dt.getData('text/plain')
        const html = dt.getData('text/html')
        // Prefer rich Markdown parser when text looks like Markdown/LaTeX (avoid discarding rich HTML on currency like $100)
        if (
          plain &&
          looksLikeRichMarkdown(plain) &&
          (!html ||
            /(^|\n)\s*(\$\$|`{3,})|(?<!\\)\$(?!\s)(?!\d+(?:[.,]\d+)?(?:\s|-|\$))([^$\n]+?)(?<!\s)\$(?![A-Za-z0-9_])|\|.+\|\s*\n\|[\s:|-]+\|/.test(
              plain
            ))
        ) {
          const parsedNodes = parseMarkdownToTipTapNodes(plain)
          if (parsedNodes.length > 0) {
            event.preventDefault()
            const pmNodes = parsedNodes
              .map((n) => {
                try {
                  return view.state.schema.nodeFromJSON(n)
                } catch {
                  return null
                }
              })
              .filter((n): n is NonNullable<typeof n> => n !== null)
            if (pmNodes.length > 0) {
              const tr = insertPastedBlockNodes(view.state, pmNodes)
              view.dispatch(tr.scrollIntoView())
              return true
            }
          }
        }

        return false
      },
      handleDrop(view, event, _slice, moved) {
        if (moved || !view.editable) return false
        const files = event.dataTransfer?.files
        if (!files || files.length === 0) return false
        const images = Array.from(files).filter((f) => f.type.startsWith('image/'))
        if (images.length === 0) return false
        event.preventDefault()
        const coords = view.posAtCoords({ left: event.clientX, top: event.clientY })
        const dropPos = coords?.pos ?? view.state.selection.from
        const anchor: PendingImageAnchor = {
          from: dropPos,
          to: dropPos,
          userSelectionUntouched: true,
          afterAnchor: null,
        }
        pendingImageAnchorsRef.current.push(anchor)
        enqueueImageUploadAndInsert(view, images, anchor, '已拖入图片', '拖入图片失败')
        return true
      },
    },
    onTransaction({ transaction }) {
      const anchors = pendingImageAnchorsRef.current
      if (anchors.length === 0) return
      const isOwnAsyncInsert = Boolean(transaction.getMeta('nbAsyncImageInsert'))
      for (const anchor of anchors) {
        if (transaction.docChanged) {
          anchor.from = transaction.mapping.map(anchor.from, 1)
          anchor.to = Math.max(anchor.from, transaction.mapping.map(anchor.to, -1))
        }
        if (!isOwnAsyncInsert && (transaction.selectionSet || transaction.docChanged)) {
          anchor.userSelectionUntouched = false
        }
      }
    },
    onUpdate({ editor: ed, transaction }) {
      // Refresh TOC whenever doc updates
      const nextToc = extractTocItemsFromDoc(ed.state.doc)
      const sig = tocSignature(nextToc)
      if (sig !== lastTocSigRef.current) {
        lastTocSigRef.current = sig
        setTocItems(nextToc)
        onTocChangeRef.current(nextToc)
      }

      if (suppressSaveRef.current) return
      // Pure toggle fold events respect `remember_fold_state`
      if (transaction.getMeta('nbToggleOperation') && !configRef.current.editor.remember_fold_state) {
        return
      }
      if (transaction.docChanged) {
        dirtyRef.current = true
        retryCountRef.current = 0
        retryPausedRef.current = false
        scheduleSaveRef.current(AUTO_SAVE_DELAY_MS)
      }
    },
  })

  // Refresh Smooth Caret immediately when config changes
  useEffect(() => {
    if (editor && !editor.isDestroyed) {
      refreshSmoothCaret(editor.view)
    }
  }, [editor, config.editor, config.appearance.reduced_motion])

  // Serialized save coordinator: at most one request is in flight, and the loop keeps draining
  // snapshots while edits continue to arrive. A rejected save leaves the page dirty for retry.
  const performSave = useCallback((): Promise<boolean> => {
    if (saveTimerRef.current !== null) {
      window.clearTimeout(saveTimerRef.current)
      saveTimerRef.current = null
    }
    const existing = inFlightRef.current
    if (existing) return existing
    if (conflictVersionRef.current !== null) return Promise.resolve(false)
    if (!dirtyRef.current) return Promise.resolve(true)
    if (!editor || editor.isDestroyed) return Promise.resolve(false)

    const task = (async (): Promise<boolean> => {
      // Yield once so `inFlightRef` is assigned before any synchronous failure can hit `finally`.
      await Promise.resolve()
      let ok = true
      try {
        while (dirtyRef.current) {
          if (conflictVersionRef.current !== null) {
            ok = false
            break
          }
          if (!editor || editor.isDestroyed) {
            ok = false
            break
          }
          if (saveTimerRef.current !== null) {
            window.clearTimeout(saveTimerRef.current)
            saveTimerRef.current = null
          }
          const savePageId = pageIdRef.current
          const expectedVersion = pageVersionRef.current
          dirtyRef.current = false
          try {
            const serialized = tipTapDocToBlocks(editor.state.doc, savePageId)
            const res = await onSaveBlocksRef.current(savePageId, serialized, expectedVersion)
            if (res.page_id !== savePageId) {
              throw new Error('保存返回的页面标识与当前页面不一致')
            }
            // Never apply a late result to a different page or after an external conflict appeared.
            if (pageIdRef.current !== savePageId) {
              ok = false
              break
            }
            if (conflictVersionRef.current !== null) {
              dirtyRef.current = true
              ok = false
              break
            }
            pageVersionRef.current = Math.max(pageVersionRef.current, res.version)
            lastSavedVersionRef.current = Math.max(lastSavedVersionRef.current, res.version)
            retryCountRef.current = 0
            retryPausedRef.current = false
            lastNotifiedErrorRef.current = null
            setSaveError(null)
            onSavedRef.current?.(savePageId, res.version)
          } catch (err) {
            dirtyRef.current = true
            ok = false
            const errMsg = err instanceof Error ? err.message : String(err)
            if (errMsg.includes('VERSION_CONFLICT') || errMsg.includes('版本冲突')) {
              if (pageIdRef.current === savePageId && mountedRef.current) {
                retryCountRef.current = 0
                retryPausedRef.current = true
                setSaveError(null)
                conflictVersionRef.current = expectedVersion + 1
                onConflictChangeRef.current?.(true)
                onNotifyRef.current?.(
                  '检测到当前页面已被外部更新（版本冲突）：本地编辑已保留，请在顶部栏选择「重载磁盘版本」或「覆盖保存」。',
                  'error'
                )
              }
            } else if (
              conflictVersionRef.current === null &&
              pageIdRef.current === savePageId &&
              mountedRef.current
            ) {
              if (lastNotifiedErrorRef.current !== errMsg) {
                lastNotifiedErrorRef.current = errMsg
                onNotifyRef.current?.(`保存页面失败：${errMsg}`, 'error')
              }
              setSaveError(errMsg)
              if (isPermanentSaveError(errMsg)) {
                retryPausedRef.current = true
              } else if (retryCountRef.current < MAX_AUTO_RETRIES) {
                const delay =
                  RETRY_BACKOFF_MS[Math.min(retryCountRef.current, RETRY_BACKOFF_MS.length - 1)]
                retryCountRef.current += 1
                scheduleSaveRef.current(delay)
              } else {
                retryPausedRef.current = true
              }
            }
            break
          }
        }
        return ok && !dirtyRef.current && conflictVersionRef.current === null
      } catch (err) {
        dirtyRef.current = true
        const errMsg = err instanceof Error ? err.message : String(err)
        if (mountedRef.current) {
          if (lastNotifiedErrorRef.current !== errMsg) {
            lastNotifiedErrorRef.current = errMsg
            onNotifyRef.current?.(`保存页面失败：${errMsg}`, 'error')
          }
          setSaveError(errMsg)
        }
        return false
      } finally {
        inFlightRef.current = null
      }
    })()
    inFlightRef.current = task
    return task
  }, [editor, setSaveError])

  const scheduleSave = useCallback(
    (delayMs = AUTO_SAVE_DELAY_MS) => {
      if (conflictVersionRef.current !== null || retryPausedRef.current) return
      if (saveTimerRef.current !== null) {
        window.clearTimeout(saveTimerRef.current)
      }
      saveTimerRef.current = window.setTimeout(() => {
        saveTimerRef.current = null
        void performSave()
      }, delayMs)
    },
    [performSave]
  )

  scheduleSaveRef.current = scheduleSave

  const flushSave = useCallback(async (): Promise<boolean> => {
    flushNodeDrafts()
    if (saveTimerRef.current !== null) {
      window.clearTimeout(saveTimerRef.current)
      saveTimerRef.current = null
    }
    while (true) {
      if (conflictVersionRef.current !== null) return false
      const existing = inFlightRef.current
      if (existing) {
        const ok = await existing
        if (!ok) return false
        continue
      }
      flushNodeDrafts()
      if (!dirtyRef.current) return true
      if (!editor || editor.isDestroyed) return false
      const ok = await performSave()
      if (!ok) return false
      if (!dirtyRef.current && inFlightRef.current === null) return true
    }
  }, [editor, flushNodeDrafts, performSave])

  const retrySave = useCallback(async (): Promise<boolean> => {
    if (conflictVersionRef.current !== null) return false
    retryCountRef.current = 0
    retryPausedRef.current = false
    lastNotifiedErrorRef.current = null
    if (saveErrorRef.current !== null) {
      dirtyRef.current = true
    }
    return flushSave()
  }, [flushSave])

  const triggerSave = useCallback(() => {
    flushNodeDrafts()
    if (conflictVersionRef.current !== null) return
    retryCountRef.current = 0
    retryPausedRef.current = false
    lastNotifiedErrorRef.current = null
    if (saveErrorRef.current !== null) {
      dirtyRef.current = true
    }
    void flushSave()
  }, [flushNodeDrafts, flushSave])

  const isDirty = useCallback((): boolean => {
    return (
      dirtyRef.current ||
      inFlightRef.current !== null ||
      conflictVersionRef.current !== null ||
      saveErrorRef.current !== null ||
      hasPendingNodeDrafts()
    )
  }, [hasPendingNodeDrafts])

  const snapshotBlocks = useCallback((): Block[] => {
    if (!editor || editor.isDestroyed) {
      return lastPropBlocksRef.current
    }
    flushNodeDrafts()
    return tipTapDocToBlocks(editor.state.doc, pageIdRef.current)
  }, [editor, flushNodeDrafts])

  const markExternalConflict = useCallback((externalVersion: number) => {
    if (conflictVersionRef.current === externalVersion) return
    conflictVersionRef.current = externalVersion
    onConflictChangeRef.current?.(true)
    dirtyRef.current = true
    if (saveTimerRef.current !== null) {
      window.clearTimeout(saveTimerRef.current)
      saveTimerRef.current = null
    }
    if (mountedRef.current) {
      onNotifyRef.current?.(
        '检测到当前页面已有外部更新：本地编辑已保留且未覆盖外部版本，可在顶部栏选择「重载磁盘版本」或「覆盖保存」。',
        'error'
      )
    }
  }, [])

  const applyExternalDocWithoutHistory = useCallback(
    (nextBlocks: typeof blocks) => {
      if (!editor || editor.isDestroyed) return
      suppressSaveRef.current = true
      try {
        const nextDoc = editor.schema.nodeFromJSON(blocksToTipTapDoc(nextBlocks))
        const tr = editor.state.tr.replaceWith(0, editor.state.doc.content.size, nextDoc.content)
        tr.setMeta('addToHistory', false)
        editor.view.dispatch(tr)
        const items = extractTocItemsFromDoc(editor.state.doc)
        lastTocSigRef.current = tocSignature(items)
        setTocItems(items)
        onTocChangeRef.current(items)
      } finally {
        suppressSaveRef.current = false
      }
    },
    [editor]
  )

  const reloadFromDisk = useCallback(
    (nextBlocks?: typeof blocks, nextVersion?: number) => {
      if (!editor || editor.isDestroyed) return
      const resolvedBlocks = nextBlocks ?? lastPropBlocksRef.current
      lastPropBlocksRef.current = resolvedBlocks
      if (typeof nextVersion === 'number') {
        pageVersionRef.current = nextVersion
        lastSavedVersionRef.current = nextVersion
      } else if (conflictVersionRef.current !== null) {
        pageVersionRef.current = Math.max(pageVersionRef.current, conflictVersionRef.current)
      }
      dirtyRef.current = false
      conflictVersionRef.current = null
      pendingExternalBlocksRef.current = null
      retryCountRef.current = 0
      retryPausedRef.current = false
      lastNotifiedErrorRef.current = null
      setSaveError(null)
      onConflictChangeRef.current?.(false)
      if (saveTimerRef.current !== null) {
        window.clearTimeout(saveTimerRef.current)
        saveTimerRef.current = null
      }
      applyExternalDocWithoutHistory(resolvedBlocks)
    },
    [applyExternalDocWithoutHistory, editor, setSaveError]
  )

  const forceOverwrite = useCallback(
    async (latestVersion: number): Promise<boolean> => {
      if (!editor || editor.isDestroyed) return false
      conflictVersionRef.current = null
      retryCountRef.current = 0
      retryPausedRef.current = false
      lastNotifiedErrorRef.current = null
      setSaveError(null)
      onConflictChangeRef.current?.(false)
      pageVersionRef.current = latestVersion
      dirtyRef.current = true
      return flushSave()
    },
    [editor, flushSave, setSaveError]
  )

  const onToggleFoldPersist = useCallback(() => {
    if (configRef.current.editor.remember_fold_state) {
      dirtyRef.current = true
      retryCountRef.current = 0
      retryPausedRef.current = false
      scheduleSave(AUTO_SAVE_DELAY_MS)
    }
  }, [scheduleSave])

  // Initial TOC sync once editor mounts
  useEffect(() => {
    if (!editor || editor.isDestroyed) return
    const items = extractTocItemsFromDoc(editor.state.doc)
    lastTocSigRef.current = tocSignature(items)
    setTocItems(items)
    onTocChangeRef.current(items)
  }, [editor])

  // Synchronize external page changes or hot-reload (`nb://db-changed` / snapshot rollback).
  // A new `blocks` reference means external content; a metadata/ack version bump keeps the
  // same blocks reference. External content never silently replaces local dirty/saving work.
  useLayoutEffect(() => {
    if (!editor || editor.isDestroyed) return
    const isDifferentPage = page.id !== pageIdRef.current
    const blocksChanged = isDifferentPage || blocks !== lastPropBlocksRef.current

    if (!blocksChanged) {
      if (page.version > pageVersionRef.current) {
        // Only adopt a single contiguous +1 version bump (e.g. own metadata update with expected_version)
        // when the editor is completely clean and not in conflict; never silently adopt jumped versions.
        if (
          page.version === pageVersionRef.current + 1 &&
          conflictVersionRef.current === null &&
          !dirtyRef.current &&
          inFlightRef.current === null &&
          !hasPendingNodeDrafts()
        ) {
          pageVersionRef.current = page.version
          lastSavedVersionRef.current = Math.max(lastSavedVersionRef.current, page.version)
        }
      }
      return
    }

    if (!isDifferentPage && (dirtyRef.current || inFlightRef.current !== null || hasPendingNodeDrafts())) {
      lastPropBlocksRef.current = blocks
      markExternalConflict(page.version)
      return
    }

    // Defer external doc replacement while IME composition is active
    if (!isDifferentPage && editor.view.composing) {
      pendingExternalBlocksRef.current = { pageId: page.id, version: page.version, blocks }
      return
    }

    if (isDifferentPage) {
      pendingImageAnchorsRef.current = []
      lastQueuedPasteAnchorRef.current = null
      manualImageAnchorRef.current = null
    }
    lastPropBlocksRef.current = blocks
    pageIdRef.current = page.id
    pageVersionRef.current = page.version
    lastSavedVersionRef.current = page.version
    dirtyRef.current = false
    conflictVersionRef.current = null
    pendingExternalBlocksRef.current = null
    retryCountRef.current = 0
    retryPausedRef.current = false
    lastNotifiedErrorRef.current = null
    setSaveError(null)
    onConflictChangeRef.current?.(false)
    if (saveTimerRef.current !== null) {
      window.clearTimeout(saveTimerRef.current)
      saveTimerRef.current = null
    }
    applyExternalDocWithoutHistory(blocks)
  }, [
    editor,
    page.id,
    page.version,
    blocks,
    hasPendingNodeDrafts,
    markExternalConflict,
    applyExternalDocWithoutHistory,
    setSaveError,
  ])

  // Apply deferred external doc reload once active IME composition finishes
  useEffect(() => {
    if (!editor || editor.isDestroyed) return
    const onCompositionEnd = () => {
      const pending = pendingExternalBlocksRef.current
      if (!pending || pending.pageId !== pageIdRef.current) return
      pendingExternalBlocksRef.current = null
      if (dirtyRef.current || inFlightRef.current !== null) {
        lastPropBlocksRef.current = pending.blocks
        markExternalConflict(pending.version)
        return
      }
      lastPropBlocksRef.current = pending.blocks
      pageVersionRef.current = pending.version
      lastSavedVersionRef.current = pending.version
      dirtyRef.current = false
      conflictVersionRef.current = null
      onConflictChangeRef.current?.(false)
      applyExternalDocWithoutHistory(pending.blocks)
    }
    const dom = editor.view.dom
    dom.addEventListener('compositionend', onCompositionEnd)
    return () => dom.removeEventListener('compositionend', onCompositionEnd)
  }, [editor, applyExternalDocWithoutHistory, markExternalConflict])

  // Unmount only cancels the debounce timer. Closing/switching is driven by the shell, which
  // awaits flushSave() before proceeding and keeps the current page/window when it fails.
  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      if (saveTimerRef.current !== null) {
        window.clearTimeout(saveTimerRef.current)
        saveTimerRef.current = null
      }
    }
  }, [])

  // Helper context bundle for toggle operations + keep shared lazy hydration bridge synced
  const toggleCtx = useMemo(
    () => ({
      onLoadChildBlocks: (parentId: string, options?: { recursiveAll?: boolean }) =>
        onLoadChildBlocksRef.current(parentId, options),
      setBlockLoading,
      onToggleFoldPersist,
      onNotify: (msg: string, variant?: 'info' | 'success' | 'warning' | 'error') =>
        onNotifyRef.current?.(msg, variant),
    }),
    [setBlockLoading, onToggleFoldPersist]
  )

  useEffect(() => {
    toggleLazyRuntimeBridge.current = toggleCtx
    return () => {
      if (toggleLazyRuntimeBridge.current === toggleCtx) {
        toggleLazyRuntimeBridge.current = null
      }
    }
  }, [toggleCtx])

  const expandPathToBlock = useCallback(
    async (blockId: string, knownAncestors?: string[]) => {
      if (!editor || editor.isDestroyed) return
      await expandPathToBlockInEditor(editor, blockId, knownAncestors, toggleCtx)
    },
    [editor, toggleCtx]
  )

  const scrollToBlock = useCallback(
    async (
      blockId: string,
      options?: { highlight?: boolean; query?: string; matchIndexInBlock?: number }
    ) => {
      if (!editor || editor.isDestroyed) return
      const knownAncestors =
        activeFindMatch && activeFindMatch.block_id === blockId
          ? activeFindMatch.ancestor_block_ids
          : tocItems.find((t) => t.blockId === blockId)?.ancestorIds

      await expandPathToBlock(blockId, knownAncestors)

      if (options?.highlight) {
        setFindHighlightState(editor.view, { flashBlockId: blockId })
        window.setTimeout(() => {
          if (!editor.isDestroyed) {
            setFindHighlightState(editor.view, { flashBlockId: null })
          }
        }, 1500)
      }

      requestAnimationFrame(() => {
        requestAnimationFrame(() => {
          const behavior: ScrollBehavior = configRef.current.appearance.reduced_motion
            ? 'auto'
            : 'smooth'
          const activeMark = surfaceRef.current?.querySelector<HTMLElement>('.nb-find-match-active')
          if (activeMark && options?.query) {
            activeMark.scrollIntoView({ behavior, block: 'center' })
            return
          }
          const blockEl = surfaceRef.current?.querySelector<HTMLElement>(
            `[data-block-id="${CSS.escape(blockId)}"]`
          )
          blockEl?.scrollIntoView({ behavior, block: 'center' })
        })
      })
    },
    [editor, activeFindMatch, tocItems, expandPathToBlock]
  )

  const setFindHighlight = useCallback(
    (query: string, match: PageFindMatch | null) => {
      if (!editor || editor.isDestroyed) return
      const seq = ++findHighlightSeqRef.current
      if (!query && !match) {
        setFindHighlightState(editor.view, { query: '', activeMatch: null })
        return
      }
      void (async () => {
        if (match?.block_id) {
          await expandPathToBlock(match.block_id, match.ancestor_block_ids)
        }
        if (editor.isDestroyed || seq !== findHighlightSeqRef.current) return
        setFindHighlightState(editor.view, { query, activeMatch: match })
        if (match?.block_id) {
          requestAnimationFrame(() => {
            if (editor.isDestroyed || seq !== findHighlightSeqRef.current) return
            const behavior: ScrollBehavior = configRef.current.appearance.reduced_motion
              ? 'auto'
              : 'smooth'
            const activeMark = surfaceRef.current?.querySelector<HTMLElement>('.nb-find-match-active')
            if (activeMark) {
              activeMark.scrollIntoView({ behavior, block: 'center' })
            } else {
              const blockEl = surfaceRef.current?.querySelector<HTMLElement>(
                `[data-block-id="${CSS.escape(match.block_id)}"]`
              )
              blockEl?.scrollIntoView({ behavior, block: 'center' })
            }
          })
        }
      })()
    },
    [editor, expandPathToBlock]
  )

  // Keep FindHighlight synced with shell props (`findQuery` & `activeFindMatch`)
  useEffect(() => {
    if (!editor || editor.isDestroyed) return
    setFindHighlight(findQuery, activeFindMatch)
  }, [editor, findQuery, activeFindMatch, setFindHighlight])

  const focusOrAppendTrailingParagraph = useCallback(() => {
    if (!editor || editor.isDestroyed || !editor.isEditable) return
    const { state } = editor
    const { doc } = state
    const lastChild = doc.lastChild

    if (
      lastChild &&
      lastChild.type.name === 'paragraph' &&
      lastChild.content.size === 0
    ) {
      const insidePos = Math.max(1, doc.content.size - 1)
      const tr = state.tr.setSelection(TextSelection.create(doc, insidePos)).scrollIntoView()
      editor.view.focus()
      editor.view.dispatch(tr)
      return
    }

    const insertPos = doc.content.size
    const emptyPara = state.schema.nodes.paragraph.create({
      blockId: generateShortId('blk'),
    })
    const tr = state.tr.insert(insertPos, emptyPara)
    tr.setSelection(TextSelection.create(tr.doc, insertPos + 1)).scrollIntoView()
    editor.view.focus()
    editor.view.dispatch(tr)
  }, [editor])

  const handleRootBlankClick = useCallback(
    (e: React.MouseEvent<HTMLElement>) => {
      if (e.button !== 0 || e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return
      const domSel = window.getSelection()
      if (domSel && !domSel.isCollapsed) return

      const target = e.target as HTMLElement | null
      if (!target) return
      if (
        target.closest(
          'button, a, input, textarea, select, iframe, [role="menu"], [role="dialog"], [role="listbox"], [data-glass-popup], [data-glass-host]'
        )
      ) {
        return
      }

      const pmEl = surfaceRef.current?.querySelector<HTMLElement>('.nb-prosemirror')
      if (!pmEl) return

      const lastBlockEl = pmEl.lastElementChild as HTMLElement | null
      const lastBottom = lastBlockEl
        ? lastBlockEl.getBoundingClientRect().bottom
        : pmEl.getBoundingClientRect().bottom

      const clickedBelowLastBlock = e.clientY > lastBottom + 2
      const clickedEmptyBottomShell =
        (target === rootRef.current || target === surfaceRef.current) &&
        e.clientY >= lastBottom - 2

      if (clickedBelowLastBlock || clickedEmptyBottomShell) {
        e.stopPropagation()
        focusOrAppendTrailingParagraph()
      }
    },
    [focusOrAppendTrailingParagraph]
  )

  // Expose imperative handle to `@frontend-shell`
  useImperativeHandle(
    ref,
    () => ({
      expandAll() {
        if (!editor || editor.isDestroyed) return
        void expandAllCollapsibles(editor, toggleCtx)
      },
      collapseAll() {
        if (!editor || editor.isDestroyed) return
        collapseAllCollapsibles(editor, onToggleFoldPersist)
      },
      hasCollapsedFolds() {
        if (!editor || editor.isDestroyed) return false
        return hasCollapsedCollapsibles(editor.state.doc)
      },
      expandPathToBlock(blockId: string, knownAncestors?: string[]) {
        return expandPathToBlock(blockId, knownAncestors)
      },
      scrollToBlock,
      setFindHighlight,
      focus(position = 'start') {
        if (!editor || editor.isDestroyed) return
        editor.commands.focus(position)
      },
      focusOrAppendTrailingParagraph,
      isDirty,
      snapshotBlocks,
      flushSave,
      retrySave,
      reloadFromDisk,
      forceOverwrite,
    }),
    [
      editor,
      toggleCtx,
      onToggleFoldPersist,
      expandPathToBlock,
      scrollToBlock,
      setFindHighlight,
      focusOrAppendTrailingParagraph,
      isDirty,
      snapshotBlocks,
      flushSave,
      retrySave,
      reloadFromDisk,
      forceOverwrite,
    ]
  )

  // File picker for `/图片` slash command (preserves mapped insertion anchor across async upload)
  const handleManualImagePick = (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(e.target.files ?? [])
    e.target.value = ''
    const savedAnchor = manualImageAnchorRef.current
    manualImageAnchorRef.current = null

    if (files.length === 0 || !editor || editor.isDestroyed || !editor.isEditable) {
      if (savedAnchor) {
        const idx = pendingImageAnchorsRef.current.indexOf(savedAnchor)
        if (idx !== -1) pendingImageAnchorsRef.current.splice(idx, 1)
      }
      return
    }

    const anchor: PendingImageAnchor =
      savedAnchor ?? {
        from: editor.state.selection.from,
        to: editor.state.selection.to,
        userSelectionUntouched: true,
        afterAnchor: null,
      }
    if (!pendingImageAnchorsRef.current.includes(anchor)) {
      pendingImageAnchorsRef.current.push(anchor)
    }
    enqueueImageUploadAndInsert(editor.view, files, anchor, '图片已插入', '图片上传失败')
  }

  const onRequestInsertImage = useCallback(() => {
    if (manualImageAnchorRef.current) {
      const oldIdx = pendingImageAnchorsRef.current.indexOf(manualImageAnchorRef.current)
      if (oldIdx !== -1) pendingImageAnchorsRef.current.splice(oldIdx, 1)
      manualImageAnchorRef.current = null
    }
    if (editor && !editor.isDestroyed) {
      const anchor: PendingImageAnchor = {
        from: editor.state.selection.from,
        to: editor.state.selection.to,
        userSelectionUntouched: true,
        afterAnchor: null,
      }
      manualImageAnchorRef.current = anchor
      pendingImageAnchorsRef.current.push(anchor)
    }
    imageInputRef.current?.click()
  }, [editor])

  const contextValue = useMemo(
    () => ({
      pageId: page.id,
      config,
      resolvedTheme,
      allPages,
      viewportSize,
      setBlockLoading,
      onLoadChildBlocks,
      onUploadAsset,
      onGenerateHtmlTemplate,
      onNavigatePage,
      onCreateSubpage,
      onNotify,
      onJumpToBlock: (blockId: string) => {
        void scrollToBlock(blockId, { highlight: true })
      },
      onToggleFoldPersist,
      onRequestInsertImage,
      registerDraftFlusher,
      triggerSave,
    }),
    [
      page.id,
      config,
      resolvedTheme,
      allPages,
      viewportSize,
      setBlockLoading,
      onLoadChildBlocks,
      onUploadAsset,
      onGenerateHtmlTemplate,
      onNavigatePage,
      onCreateSubpage,
      onNotify,
      scrollToBlock,
      onToggleFoldPersist,
      onRequestInsertImage,
      registerDraftFlusher,
      triggerSave,
    ]
  )

  return (
    <EditorContextProvider value={contextValue}>
      <EditorTocProvider value={tocItems}>
        <EditorLoadingProvider value={loadingBlockIds}>
          <article
            ref={rootRef}
            onClick={handleRootBlankClick}
            className="nb-editor-root nb-editor-canvas"
          >
            <div ref={surfaceRef} className="nb-editor-surface pl-[68px]">
              {editor && <BlockGutterControls editor={editor} surfaceRef={surfaceRef} />}
              <EditorContent editor={editor} />
            </div>

            <input
              ref={imageInputRef}
              type="file"
              accept="image/*"
              className="hidden"
              onChange={handleManualImagePick}
            />
          </article>

          {/* Floating Liquid Glass Overlays & Contextual Menus (outside pure-DOM .nb-editor-canvas) */}
          {editor && (
            <>
              <SlashCommandMenu editor={editor} />
              <SelectionBubbleMenu editor={editor} />
              <TableControls editor={editor} />
            </>
          )}
        </EditorLoadingProvider>
      </EditorTocProvider>
    </EditorContextProvider>
  )
})

export default NoteEditor
