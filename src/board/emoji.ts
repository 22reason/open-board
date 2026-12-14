/**
 * Emoji short names, as the protocol stores them. The table is the one @vercel/board ships
 * (Apache-2.0): canonical name -> [characters, Slack aliases], space separated.
 * Generated; regenerate from node_modules/@vercel/board/dist/emoji-*.mjs when it changes.
 */

import { HttpError } from '../protocol/wire'

const TABLE: Record<string, [string, string]> = {
  '100': ['💯', ''],
  thumbs_up: ['👍', '+1 thumbsup'],
  thumbs_down: ['👎', '-1 thumbsdown'],
  clap: ['👏', ''],
  wave: ['👋', ''],
  pray: ['🙏', ''],
  muscle: ['💪', ''],
  ok_hand: ['👌', ''],
  point_up: ['👆', ''],
  point_down: ['👇', ''],
  point_left: ['👈', ''],
  point_right: ['👉', ''],
  raised_hands: ['🙌', ''],
  shrug: ['🤷', ''],
  facepalm: ['🤦', ''],
  heart: ['❤️ ❤', ''],
  smile: ['😊', 'slightly_smiling_face'],
  laugh: ['😂 😆', 'laughing satisfied joy'],
  thinking: ['🤔', 'thinking_face'],
  sad: ['😢', 'cry white_frowning_face'],
  cry: ['😭', 'sob'],
  angry: ['😠', ''],
  love_eyes: ['😍', 'heart_eyes'],
  cool: ['😎', 'sunglasses'],
  wink: ['😉', ''],
  surprised: ['😮', 'open_mouth'],
  worried: ['😟', ''],
  confused: ['😕', ''],
  neutral: ['😐', 'neutral_face'],
  sleeping: ['😴', ''],
  sick: ['🤢', 'nauseated_face'],
  mind_blown: ['🤯', 'exploding_head'],
  relieved: ['😌', ''],
  grimace: ['😬', 'grimacing'],
  rolling_eyes: ['🙄', ''],
  hug: ['🤗', 'hugging_face'],
  zany: ['🤪', 'zany_face'],
  check: ['✅ ✔️', 'white_check_mark heavy_check_mark'],
  x: ['❌ ✖️', 'heavy_multiplication_x'],
  question: ['❓ ?', ''],
  exclamation: ['❗', ''],
  warning: ['⚠️', ''],
  stop: ['🛑', 'octagonal_sign'],
  info: ['ℹ️', 'information_source'],
  fire: ['🔥', ''],
  star: ['⭐', ''],
  sparkles: ['✨', ''],
  lightning: ['⚡', 'zap'],
  boom: ['💥', ''],
  eyes: ['👀', ''],
  green_circle: ['🟢', 'large_green_circle'],
  yellow_circle: ['🟡', 'large_yellow_circle'],
  red_circle: ['🔴', ''],
  blue_circle: ['🔵', 'large_blue_circle'],
  white_circle: ['⚪', ''],
  black_circle: ['⚫', ''],
  rocket: ['🚀', ''],
  party: ['🎉 🥳', 'tada partying_face'],
  confetti: ['🎊', 'confetti_ball'],
  balloon: ['🎈', ''],
  gift: ['🎁', ''],
  trophy: ['🏆', ''],
  medal: ['🥇', 'first_place_medal'],
  lightbulb: ['💡', 'bulb'],
  gear: ['⚙️', ''],
  wrench: ['🔧', ''],
  hammer: ['🔨', ''],
  bug: ['🐛', ''],
  link: ['🔗', ''],
  lock: ['🔒', ''],
  unlock: ['🔓', ''],
  key: ['🔑', ''],
  pin: ['📌', 'pushpin'],
  memo: ['📝', ''],
  clipboard: ['📋', ''],
  calendar: ['📅', ''],
  clock: ['🕐', 'clock1'],
  hourglass: ['⏳', ''],
  bell: ['🔔', ''],
  megaphone: ['📢', 'mega'],
  speech_bubble: ['💬', 'speech_balloon'],
  email: ['📧', ''],
  inbox: ['📥', 'inbox_tray'],
  outbox: ['📤', 'outbox_tray'],
  package: ['📦', ''],
  folder: ['📁', 'file_folder'],
  file: ['📄', 'page_facing_up'],
  chart_up: ['📈', 'chart_with_upwards_trend'],
  chart_down: ['📉', 'chart_with_downwards_trend'],
  coffee: ['☕', ''],
  pizza: ['🍕', ''],
  beer: ['🍺', ''],
  arrow_up: ['⬆️', ''],
  arrow_down: ['⬇️', ''],
  arrow_left: ['⬅️', ''],
  arrow_right: ['➡️', ''],
  refresh: ['🔄', 'arrows_counterclockwise'],
  sun: ['☀️', 'sunny'],
  cloud: ['☁️', ''],
  rain: ['🌧️', 'rain_cloud'],
  snow: ['❄️', 'snowflake'],
  rainbow: ['🌈', ''],
  rotating_light: ['🚨', ''],
  ship: ['🚢', ''],
}

const CANONICAL = new Map<string, string>()
const BY_CHARACTER = new Map<string, string>()
const bare = (s: string) => s.replace(/\uFE0F/g, '')
for (const [name, [characters, aliases]] of Object.entries(TABLE)) {
  CANONICAL.set(name, name)
  for (const alias of aliases.split(' ').filter(Boolean))
    if (!CANONICAL.has(alias)) CANONICAL.set(alias, name)
  for (const ch of characters.split(' ').filter(Boolean))
    if (!BY_CHARACTER.has(bare(ch))) BY_CHARACTER.set(bare(ch), name)
}

const RESERVED = new Set(['constructor', '__proto__', 'prototype'])

/** `eyes`, `:eyes:`, `+1`, or a character -> a canonical short name. Else 400 invalid_request. */
export function normalizeEmoji(input: string): string {
  const trimmed = input.trim()
  const named = /^:?([a-z0-9_+-]+):?$/i.exec(trimmed)
  const name = named
    ? (CANONICAL.get(named[1]!.toLowerCase()) ?? named[1]!.toLowerCase())
    : BY_CHARACTER.get(bare(trimmed))
  if (!name || name.length > 64 || RESERVED.has(name)) {
    throw new HttpError(
      400,
      'invalid_request',
      `emoji: unknown emoji ${JSON.stringify(input)}; use a short name like eyes or thumbs_up`,
    )
  }
  return name
}
