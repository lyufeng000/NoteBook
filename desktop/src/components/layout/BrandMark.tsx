import { cn } from '@/lib/utils'

export interface BrandMarkProps {
  size?: number
  className?: string
}

/**
 * NoteBook 「折页 N · Folio N」统一品牌标志组件。
 * - `size <= 32`：采用 `notebook-app-icon-small.svg` 宽缝特调路径，保证小尺寸下折页缝隙锐利不糊边。
 * - `size > 32`：采用 `notebook-app-icon.svg` 标准主标路径，呈现完整几何比例。
 */
export function BrandMark({ size = 24, className }: BrandMarkProps) {
  const useSmall = size <= 32

  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox="0 0 256 256"
      width={size}
      height={size}
      aria-hidden="true"
      data-brand-mark="folio-n"
      data-variant={useSmall ? 'small' : 'standard'}
      style={{ width: size, height: size }}
      className={cn(
        'block aspect-square shrink-0 rounded-[22%] dark:ring-1 dark:ring-white/15',
        className
      )}
    >
      <rect x="0" y="0" width="256" height="256" rx="56" fill="#161922" />
      {useSmall ? (
        <g transform="translate(35.84 34.84) scale(0.72)">
          <path
            fill="#60A5FA"
            d="M 24 52.45 A 3.5 3.5 0 0 1 29.97 49.97 L 212.03 232.03 A 3.5 3.5 0 0 1 209.55 238 L 173.24 238 A 3 3 0 0 1 171.12 237.12 L 75.12 141.12 A 3 3 0 0 0 70 143.24 L 70 233 A 5 5 0 0 1 65 238 L 36 238 A 12 12 0 0 1 24 226 Z"
          />
          <path
            fill="#FFFFFF"
            d="M 232 203.55 A 3.5 3.5 0 0 1 226.03 206.03 L 43.97 23.97 A 3.5 3.5 0 0 1 46.45 18 L 82.76 18 A 3 3 0 0 1 84.88 18.88 L 180.88 114.88 A 3 3 0 0 0 186 112.76 L 186 23 A 5 5 0 0 1 191 18 L 220 18 A 12 12 0 0 1 232 30 Z"
          />
        </g>
      ) : (
        <g transform="translate(40.96 39.96) scale(0.68)">
          <path
            fill="#60A5FA"
            d="M 35 62.36 A 4.5 4.5 0 0 1 42.68 59.18 L 204.82 221.32 A 4.5 4.5 0 0 1 201.64 229 L 172.16 229 A 4 4 0 0 1 169.33 227.83 L 83.83 142.33 A 4 4 0 0 0 77 145.16 L 77 223 A 6 6 0 0 1 71 229 L 49 229 A 14 14 0 0 1 35 215 Z"
          />
          <path
            fill="#FFFFFF"
            d="M 221 193.64 A 4.5 4.5 0 0 1 213.32 196.82 L 51.18 34.68 A 4.5 4.5 0 0 1 54.36 27 L 83.84 27 A 4 4 0 0 1 86.67 28.17 L 172.17 113.67 A 4 4 0 0 0 179 110.84 L 179 33 A 6 6 0 0 1 185 27 L 207 27 A 14 14 0 0 1 221 41 Z"
          />
        </g>
      )}
    </svg>
  )
}
