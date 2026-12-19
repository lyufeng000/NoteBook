import { createContext, useContext } from 'react'
import type {
  AppConfig,
  AssetUploadResult,
  Block,
  HtmlTemplateRequest,
  NotifyVariant,
  Page,
  TocItem,
} from '@/lib/types'

export interface EditorViewportSize {
  width: number
  height: number
}

export interface EditorContextValue {
  pageId: string
  config: AppConfig
  resolvedTheme: 'light' | 'dark'
  allPages: Page[]
  viewportSize: EditorViewportSize
  setBlockLoading: (blockId: string, loading: boolean) => void
  onLoadChildBlocks: (
    parentBlockId: string,
    options?: { recursiveAll?: boolean }
  ) => Promise<Block[]>
  onUploadAsset: (file: File) => Promise<AssetUploadResult>
  onGenerateHtmlTemplate: (req: HtmlTemplateRequest) => Promise<string>
  onNavigatePage: (pageId: string) => void
  onCreateSubpage?: (title?: string) => Promise<Page>
  onNotify?: (message: string, variant?: NotifyVariant) => void
  onJumpToBlock: (blockId: string) => void
  onToggleFoldPersist: () => void
  onRequestInsertImage: () => void
  registerDraftFlusher: (flusher: () => boolean, isPending?: () => boolean) => () => void
  triggerSave: () => void
}

const EditorContext = createContext<EditorContextValue | null>(null)
const EditorTocContext = createContext<TocItem[]>([])
const EditorLoadingContext = createContext<ReadonlySet<string>>(new Set())

export const EditorContextProvider = EditorContext.Provider
export const EditorTocProvider = EditorTocContext.Provider
export const EditorLoadingProvider = EditorLoadingContext.Provider

export function useEditorContext(): EditorContextValue {
  const ctx = useContext(EditorContext)
  if (!ctx) {
    throw new Error('useEditorContext must be used inside EditorContextProvider')
  }
  return ctx
}

export function useEditorToc(): TocItem[] {
  return useContext(EditorTocContext)
}

export function useEditorLoading(): ReadonlySet<string> {
  return useContext(EditorLoadingContext)
}
