import { signal } from '@preact/signals'
import type { WireTask } from '../../../src/protocol/wire'
import type { Msg } from '../types'

/** Ticks every 30 s so relative times stay true without re-rendering on every frame. */
export const now = signal(Date.now())
setInterval(() => {
  now.value = Date.now()
}, 30_000)

export function ago(iso: string, at: number): string {
  const t = Date.parse(iso)
  if (Number.isNaN(t)) return ''
  const s = Math.max(0, (at - t) / 1000)
  if (s < 45) return 'now'
  if (s < 3600) return `${Math.round(s / 60)}m`
  if (s < 86_400) return `${Math.round(s / 3600)}h`
  if (s < 7 * 86_400) return `${Math.round(s / 86_400)}d`
  const d = new Date(t)
  const sameYear = d.getFullYear() === new Date(at).getFullYear()
  return d.toLocaleDateString(undefined, {
    month: 'short',
    day: 'numeric',
    ...(sameYear ? {} : { year: 'numeric' }),
  })
}

export function Time({ iso }: { iso: string }) {
  return (
    <time class="time" dateTime={iso} title={new Date(iso).toLocaleString()}>
      {ago(iso, now.value)}
    </time>
  )
}

const hues = [210, 260, 330, 20, 140, 180, 45, 290]
function hue(s: string) {
  let h = 0
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0
  return hues[Math.abs(h) % hues.length]
}

export function Avatar({ author, size = 28 }: { author: Msg['author']; size?: number }) {
  if (author.avatar)
    return <img class="avatar" src={author.avatar} alt="" width={size} height={size} loading="lazy" />
  const name = author.name || author.handle || '?'
  return (
    <span
      class="avatar initial"
      style={{ '--h': String(hue(author.handle ?? name)), width: `${size}px`, height: `${size}px` }}
      aria-hidden="true"
    >
      {name.slice(0, 1).toUpperCase()}
    </span>
  )
}

export function Who({ author }: { author: Msg['author'] }) {
  return (
    <span class="who">
      <span class="handle">{author.via ? author.name : author.handle}</span>
      {author.via && <span class="via"> via {author.via.name}</span>}
      {author.kind !== 'person' && author.kind !== 'agent' && <span class="kind">{author.kind}</span>}
    </span>
  )
}

export function Labels({
  labels,
  onRemove,
}: {
  labels: Record<string, string>
  onRemove?: (k: string) => void
}) {
  const keys = Object.keys(labels).filter((k) => k !== 'board.task')
  if (!keys.length) return null
  return (
    <span class="labels">
      {keys.map((k) => (
        <span class="label" key={k} title={`${k}=${labels[k]}`}>
          <span class="lk">{k}</span>
          <span class="lv">{labels[k]}</span>
          {onRemove && !k.startsWith('board.') && (
            <button type="button" class="lx" aria-label={`Remove ${k}`} onClick={() => onRemove(k)}>
              ×
            </button>
          )}
        </span>
      ))}
    </span>
  )
}

export function TaskBadge({ task }: { task?: WireTask }) {
  if (!task) return null
  return (
    <span class={`task ${task.state}`} title={task.reason ?? task.result ?? `task ${task.state}`}>
      {task.state}
    </span>
  )
}

export function Kbd({ k }: { k: string }) {
  return <kbd>{k}</kbd>
}

/** A ref that focuses its element once, when it mounts. */
export function focusOnMount(el: HTMLElement | null) {
  if (el && document.activeElement !== el) el.focus()
}
