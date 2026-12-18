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

  const configRef = useRef(config)
  configRef.current = config
  const onSaveBlocksRef = useRef(onSaveBlocks)
  onSaveBlocksRef.current = onSaveBlocks
  const onSavedRef = useRef(onSaved)
  onSavedRef.current = onSaved
  const onConflictChangeRef = useRef(onConflictChange)
  onConflictChangeRef.current = onConflictChange
  const onUploadAssetRef = useRef(onUploadAsset)
  onUploadAssetRef.current = onUploadAsset
  const onNotifyRef = useRef(onNotify)
  onNotifyRef.current = onNotify
  const onTocChangeRef = useRef(onTocChange)
  onTocChangeRef.current = onTocChange
  const onLoadChildBlocksRef = useRef(onLoadChildBlocks)
  onLoadChildBlocksRef.current = onLoadChildBlocks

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

  const scheduleSaveRef = useRef<() => void>(() => {})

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
        // Open link on Ctrl/Cmd + Click
        const target = event.target as HTMLElement | null
        const linkEl = target?.closest('a')
        if (linkEl && (event.ctrlKey || event.metaKey)) {
          const href = linkEl.getAttribute('href')
          if (href) {
            window.open(href, '_blank', 'noopener,noreferrer')
            return true
          }
        }
        return false
      },
      handlePaste(view, event) {
        const dt = event.clipboardData
        if (!dt) return false

        // 1. Pasted screenshot / image file -> upload to asset_blobs & insert imageBlock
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
          const originPageId = pageIdRef.current
          void (async () => {
            for (const file of imageFiles) {
              try {
                const res = await onUploadAssetRef.current(file)
                if (view.isDestroyed || !mountedRef.current || pageIdRef.current !== originPageId || !view.editable) {
                  return
                }
                const node = view.state.schema.nodes.imageBlock.create({
                  blockId: generateShortId('blk'),
                  assetHash: res.hash,
                  src: res.url,
                  widthPct: 100,
                  caption: '',
                })
                const tr = insertPastedBlockNodes(view.state, [node])
                view.dispatch(tr.scrollIntoView())
                onNotifyRef.current?.(`已粘贴并去重入库图片（${res.filename}）`, 'success')
              } catch (err) {
                if (mountedRef.current && pageIdRef.current === originPageId) {
                  onNotifyRef.current?.(
                    `图片粘贴入库失败：${err instanceof Error ? err.message : String(err)}`,
                    'error'
                  )
                }
              }
            }
          })()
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
        const originPageId = pageIdRef.current
        const coords = view.posAtCoords({ left: event.clientX, top: event.clientY })
        let targetPos = coords?.pos ?? view.state.selection.from
        void (async () => {
          for (const file of images) {
            try {
              const res = await onUploadAssetRef.current(file)
              if (view.isDestroyed || !mountedRef.current || pageIdRef.current !== originPageId || !view.editable) {
                return
              }
              const node = view.state.schema.nodes.imageBlock.create({
                blockId: generateShortId('blk'),
                assetHash: res.hash,
                src: res.url,
                widthPct: 100,
                caption: '',
              })
              const clampedPos = Math.max(0, Math.min(targetPos, view.state.doc.content.size))
              const tr = insertPastedBlockNodes(view.state, [node], clampedPos)
              targetPos = Math.min(tr.doc.content.size, clampedPos + node.nodeSize)
              view.dispatch(tr.scrollIntoView())
              onNotifyRef.current?.(`已拖入图片（${res.filename}）`, 'success')
            } catch (err) {
              if (mountedRef.current && pageIdRef.current === originPageId) {
                onNotifyRef.current?.(
                  `拖入图片失败：${err instanceof Error ? err.message : String(err)}`,
                  'error'
                )
              }
            }
          }
        })()
        return true
      },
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
        scheduleSaveRef.current()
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
            onSavedRef.current?.(savePageId, res.version)
          } catch (err) {
            dirtyRef.current = true
            ok = false
            const errMsg = err instanceof Error ? err.message : String(err)
            if (errMsg.includes('VERSION_CONFLICT') || errMsg.includes('版本冲突')) {
              if (pageIdRef.current === savePageId && mountedRef.current) {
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
              onNotifyRef.current?.(`保存页面失败：${errMsg}`, 'error')
              // Retry transient non-conflict failures automatically
              scheduleSaveRef.current()
            }
            break
          }
        }
        return ok && !dirtyRef.current && conflictVersionRef.current === null
      } catch (err) {
        dirtyRef.current = true
        if (mountedRef.current) {
          onNotifyRef.current?.(
            `保存页面失败：${err instanceof Error ? err.message : String(err)}`,
            'error'
          )
        }
        return false
      } finally {
        inFlightRef.current = null
      }
    })()
    inFlightRef.current = task
    return task
  }, [editor])

  const scheduleSave = useCallback(() => {
    if (conflictVersionRef.current !== null) return
    if (saveTimerRef.current !== null) {
      window.clearTimeout(saveTimerRef.current)
    }
    saveTimerRef.current = window.setTimeout(() => {
      saveTimerRef.current = null
      void performSave()
    }, AUTO_SAVE_DELAY_MS)
  }, [performSave])

  scheduleSaveRef.current = scheduleSave

  const flushSave = useCallback(async (): Promise<boolean> => {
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
      if (!dirtyRef.current) return true
      if (!editor || editor.isDestroyed) return false
      const ok = await performSave()
      if (!ok) return false
      if (!dirtyRef.current && inFlightRef.current === null) return true
    }
  }, [editor, performSave])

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
      onConflictChangeRef.current?.(false)
      if (saveTimerRef.current !== null) {
        window.clearTimeout(saveTimerRef.current)
        saveTimerRef.current = null
      }
      applyExternalDocWithoutHistory(resolvedBlocks)
    },
    [applyExternalDocWithoutHistory, editor]
  )

  const forceOverwrite = useCallback(
    async (latestVersion: number): Promise<boolean> => {
      if (!editor || editor.isDestroyed) return false
      conflictVersionRef.current = null
      onConflictChangeRef.current?.(false)
      pageVersionRef.current = latestVersion
      dirtyRef.current = true
      return flushSave()
    },
    [editor, flushSave]
  )

  const onToggleFoldPersist = useCallback(() => {
    if (configRef.current.editor.remember_fold_state) {
      dirtyRef.current = true
      scheduleSave()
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
        // Never silently adopt a newer backend version while in conflict or when local edits are dirty
        if (conflictVersionRef.current !== null || dirtyRef.current) return
        pageVersionRef.current = page.version
        lastSavedVersionRef.current = Math.max(lastSavedVersionRef.current, page.version)
      }
      return
    }

    if (!isDifferentPage && (dirtyRef.current || inFlightRef.current !== null)) {
      lastPropBlocksRef.current = blocks
      markExternalConflict(page.version)
      return
    }

    // Defer external doc replacement while IME composition is active
    if (!isDifferentPage && editor.view.composing) {
      pendingExternalBlocksRef.current = { pageId: page.id, version: page.version, blocks }
      return
    }

    lastPropBlocksRef.current = blocks
    pageIdRef.current = page.id
    pageVersionRef.current = page.version
    lastSavedVersionRef.current = page.version
    dirtyRef.current = false
    conflictVersionRef.current = null
    pendingExternalBlocksRef.current = null
    onConflictChangeRef.current?.(false)
    if (saveTimerRef.current !== null) {
      window.clearTimeout(saveTimerRef.current)
      saveTimerRef.current = null
    }
    applyExternalDocWithoutHistory(blocks)
  }, [editor, page.id, page.version, blocks, markExternalConflict, applyExternalDocWithoutHistory])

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
      onLoadChildBlocks: (parentId: string) => onLoadChildBlocksRef.current(parentId),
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
      flushSave,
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
      performSave,
      flushSave,
      reloadFromDisk,
      forceOverwrite,
    ]
  )

  // File picker for `/图片` slash command
  const handleManualImagePick = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0]
    e.target.value = ''
    if (!file || !editor || editor.isDestroyed || !editor.isEditable) return
    const originPageId = pageIdRef.current
    try {
      const res = await onUploadAsset(file)
      if (editor.isDestroyed || !mountedRef.current || pageIdRef.current !== originPageId || !editor.isEditable) {
        return
      }
      const node = editor.state.schema.nodes.imageBlock.create({
        blockId: generateShortId('blk'),
        assetHash: res.hash,
        src: res.url,
        widthPct: 100,
        caption: '',
      })
      const tr = insertPastedBlockNodes(editor.state, [node])
      editor.view.dispatch(tr.scrollIntoView())
      onNotify?.(`图片已插入（${res.filename}）`, 'success')
    } catch (err) {
      if (mountedRef.current && pageIdRef.current === originPageId) {
        onNotify?.(`图片上传失败：${err instanceof Error ? err.message : String(err)}`, 'error')
      }
    }
  }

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
      onRequestInsertImage: () => {
        imageInputRef.current?.click()
      },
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
