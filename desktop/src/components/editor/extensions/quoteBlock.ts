import Blockquote from '@tiptap/extension-blockquote'
import { isCustomHexColor, isPastelHex } from '@/lib/colors'
import type { BlockBgColor } from '@/lib/types'
import { normalizeBgColor } from '../serializer'

export const BLOCK_BG_COLORS: ReadonlyArray<{
  value: BlockBgColor
  label: string
  swatchClass: string
}> = [
  { value: 'default', label: '默认无底色', swatchClass: 'bg-transparent border-neutral-300 dark:border-neutral-600' },
  { value: 'gray', label: '浅灰', swatchClass: 'bg-neutral-200 dark:bg-neutral-700' },
  { value: 'brown', label: '暖棕', swatchClass: 'bg-amber-200/70 dark:bg-amber-900/60' },
  { value: 'orange', label: '浅橙', swatchClass: 'bg-orange-200/80 dark:bg-orange-900/60' },
  { value: 'yellow', label: '浅黄', swatchClass: 'bg-yellow-200/80 dark:bg-yellow-900/60' },
  { value: 'green', label: '浅绿', swatchClass: 'bg-emerald-200/80 dark:bg-emerald-900/60' },
  { value: 'blue', label: '浅蓝', swatchClass: 'bg-sky-200/80 dark:bg-sky-900/60' },
  { value: 'purple', label: '浅紫', swatchClass: 'bg-violet-200/80 dark:bg-violet-900/60' },
  { value: 'pink', label: '浅粉', swatchClass: 'bg-pink-200/80 dark:bg-pink-900/60' },
  { value: 'red', label: '浅红', swatchClass: 'bg-rose-200/80 dark:bg-rose-900/60' },
]

/**
 * Extended semantic `<blockquote>` supporting optional subtle background tints
 * (`bg_color`, preset or custom hex) for highlighting key points, pitfalls, and summaries.
 */
export const QuoteBlock = Blockquote.extend({
  addAttributes() {
    return {
      ...this.parent?.(),
      bgColor: {
        default: 'default' as BlockBgColor,
        parseHTML: (el) => normalizeBgColor(el.getAttribute('data-bg-color')),
        renderHTML: (attrs) => {
          const val = normalizeBgColor(attrs.bgColor)
          if (isCustomHexColor(val)) {
            return {
              'data-bg-color': val,
              'data-bg-tone': isPastelHex(val) ? 'pastel' : 'vivid',
              class: 'nb-quote nb-bg-custom',
              style: `--nb-custom-bg: ${val}`,
            }
          }
          return {
            'data-bg-color': val,
            class: `nb-quote nb-bg-${val}`,
          }
        },
      },
      collapsed: {
        default: false,
        parseHTML: (el) => el.getAttribute('data-collapsed') === 'true',
        renderHTML: (attrs) => (attrs.collapsed ? { 'data-collapsed': 'true' } : {}),
      },
      hasChildren: {
        default: false,
        renderHTML: (attrs) => (attrs.hasChildren ? { 'data-has-children': 'true' } : {}),
      },
      childrenLoaded: {
        default: true,
        renderHTML: (attrs) =>
          attrs.childrenLoaded === false ? { 'data-children-loaded': 'false' } : {},
      },
      childrenCount: {
        default: 0,
      },
    }
  },
})
