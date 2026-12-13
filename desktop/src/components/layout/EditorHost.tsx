import { forwardRef } from 'react'
import { NoteEditor } from '@/components/editor'
import type { NoteEditorHandle, NoteEditorProps } from '@/lib/types'

/**
 * Direct static host bridge for `@editor-dev`'s `<NoteEditor />`
 * ensuring zero first-paint flash and full compile-time contract checking.
 */
export const EditorHost = forwardRef<NoteEditorHandle, NoteEditorProps>(function EditorHost(
  props,
  ref
) {
  return <NoteEditor ref={ref} {...props} />
})
