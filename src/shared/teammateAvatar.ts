/**
 * 队友头像规则（PA-04 #133，参考 OpenBot 的 avatarSeed / avatarHue / avatarColor）。
 *
 * OpenBot 用 seed 稳定派生形状与表情，用 hue 或显式 color 覆盖头色；这里保留同一套
 * 数据语义，但不引入 bloub/plush 动画依赖 —— 形状与表情由 TeammateAvatar.vue 用
 * 纯 SVG 渲染，便于跟随主题与做无障碍标注。
 */

/** 固定色相盘，与 OpenBot 的 AVATAR_HUES 一致。 */
export const TEAMMATE_AVATAR_HUES = [0, 30, 55, 100, 150, 185, 215, 245, 280, 320] as const
export type TeammateAvatarHue = (typeof TEAMMATE_AVATAR_HUES)[number]

export const TEAMMATE_AVATAR_HUE_COLORS: Readonly<Record<TeammateAvatarHue, string>> = {
  0: '#e5544b',
  30: '#f08a3c',
  55: '#e8b93f',
  100: '#8ece34',
  150: '#3fae6a',
  185: '#35b6b0',
  215: '#3b82f6',
  245: '#5d67ee',
  280: '#8b5cf6',
  320: '#ec6aa6',
}

/** seed 未指定 hue/color 时，从这组颜色里稳定挑一个。 */
export const TEAMMATE_AVATAR_AUTOMATIC_COLORS = [
  '#e5544b',
  '#f08a3c',
  '#e8b93f',
  '#3fae6a',
  '#35b6b0',
  '#3b82f6',
  '#8b5cf6',
  '#ec6aa6',
] as const

export const TEAMMATE_AVATAR_SHAPES = [
  'circle',
  'pebble',
  'squircle',
  'capsule',
  'triangle',
  'hexagon',
  'cloud',
  'square',
  'diamond',
  'pentagon',
] as const
export type TeammateAvatarShape = (typeof TEAMMATE_AVATAR_SHAPES)[number]

export const TEAMMATE_AVATAR_FACES = [
  'smile',
  'grin',
  'neutral',
  'surprised',
  'wink',
  'calm',
] as const
export type TeammateAvatarFace = (typeof TEAMMATE_AVATAR_FACES)[number]

/** 与 OpenBot 相同的 seed 约束：小写字母、数字、冒号、连字符。 */
export const TEAMMATE_AVATAR_SEED_PATTERN = /^[a-z0-9:-]{1,128}$/

const AVATAR_COLOR_PATTERN = /^#[0-9a-f]{6}$/

export function isTeammateAvatarSeed(value: unknown): value is string {
  return typeof value === 'string' && TEAMMATE_AVATAR_SEED_PATTERN.test(value)
}

export function isTeammateAvatarHue(value: unknown): value is TeammateAvatarHue {
  return typeof value === 'number' && (TEAMMATE_AVATAR_HUES as readonly number[]).includes(value)
}

export function isTeammateAvatarColor(value: unknown): value is string {
  return typeof value === 'string' && AVATAR_COLOR_PATTERN.test(value)
}

/** FNV-1a：跨进程、跨重启稳定，不依赖平台 Math.random。 */
export function stableTeammateAvatarIndex(seed: string, length: number): number {
  let hash = 0x811c9dc5
  for (let index = 0; index < seed.length; index += 1) {
    hash ^= seed.charCodeAt(index)
    hash = Math.imul(hash, 0x01000193)
  }
  return (hash >>> 0) % length
}

export function teammateAvatarShape(seed: string): TeammateAvatarShape {
  return TEAMMATE_AVATAR_SHAPES[stableTeammateAvatarIndex(`${seed}:shape`, TEAMMATE_AVATAR_SHAPES.length)]
}

export function teammateAvatarFace(seed: string): TeammateAvatarFace {
  return TEAMMATE_AVATAR_FACES[stableTeammateAvatarIndex(`${seed}:face`, TEAMMATE_AVATAR_FACES.length)]
}

export function teammateAvatarAutomaticColor(seed: string): string {
  return TEAMMATE_AVATAR_AUTOMATIC_COLORS[
    stableTeammateAvatarIndex(`${seed}:color`, TEAMMATE_AVATAR_AUTOMATIC_COLORS.length)
  ]
}

/**
 * 头色优先级与 OpenBot 一致：显式 color > hue 色盘 > seed 自动色。
 * 传入非法 hue 时退回自动色，避免坏数据渲染成透明头像。
 */
export function teammateAvatarHeadColor(
  seed: string,
  hue: TeammateAvatarHue | null,
  color: string | null = null,
): string {
  if (isTeammateAvatarColor(color)) return color
  if (isTeammateAvatarHue(hue)) return TEAMMATE_AVATAR_HUE_COLORS[hue]
  return teammateAvatarAutomaticColor(seed)
}

/** 按头色亮度选深/浅脸部色，保证眼睛与嘴巴在任意色盘上可读。 */
export function teammateAvatarFaceColor(headColor: string): string {
  if (!isTeammateAvatarColor(headColor)) return '#ffffff'
  const channels = [1, 3, 5].map((offset) => {
    const value = Number.parseInt(headColor.slice(offset, offset + 2), 16) / 255
    return value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4
  })
  const luminance = 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2]
  return luminance > 0.45 ? '#1f2329' : '#ffffff'
}
