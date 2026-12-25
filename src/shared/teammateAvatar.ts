/**
 * 队友头像规则：seed → 动物 + hue/color 覆盖色。
 *
 * 头像主体是一张单色毛毡风格的动物脸（12 生肖 + 8 种常见动物），由
 * `src/components/team/AnimalAvatar.vue` 用内联 SVG 绘制，头色沿用固定色盘。
 * 动物只由 `avatarAnimal` 决定；为 null 时按 seed 稳定派生，旧数据无需迁移。
 *
 * 本模块保持纯数据（不 import 渲染层）：electron 主进程的校验与单元测试都依赖它。
 */

/** 固定色相盘，与 OpenBot 的 AVATAR_HUES 一致。 */
export const TEAMMATE_AVATAR_HUES = [0, 30, 55, 100, 150, 185, 215, 245, 280, 320] as const
export type TeammateAvatarHue = (typeof TEAMMATE_AVATAR_HUES)[number]

export const TEAMMATE_AVATAR_HUE_COLORS: Readonly<Record<TeammateAvatarHue, string>> = {
  0: '#e8483f',
  30: '#f08a24',
  55: '#f0b429',
  100: '#8ece34',
  150: '#3ecf8e',
  185: '#2fbfa0',
  215: '#3b93f0',
  245: '#5d67ee',
  280: '#8b5cf6',
  320: '#e152b0',
}

/** seed 未指定 hue/color 时，从这组颜色里稳定挑一个（OpenBot 的 AUTOMATIC_COLORS）。 */
export const TEAMMATE_AVATAR_AUTOMATIC_COLORS = [
  '#e8483f',
  '#f08a24',
  '#f0b429',
  '#3ecf8e',
  '#2fbfa0',
  '#3b93f0',
  '#8b5cf6',
  '#e152b0',
] as const

/** 12 生肖在前，8 种常见动物在后；顺序即选择器里的展示顺序。 */
export const TEAMMATE_AVATAR_ANIMALS = [
  'rat',
  'ox',
  'tiger',
  'rabbit',
  'dragon',
  'snake',
  'horse',
  'goat',
  'monkey',
  'rooster',
  'dog',
  'pig',
  'cat',
  'bear',
  'panda',
  'fox',
  'owl',
  'penguin',
  'frog',
  'koala',
] as const
export type TeammateAvatarAnimal = (typeof TEAMMATE_AVATAR_ANIMALS)[number]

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

export function isTeammateAvatarAnimal(value: unknown): value is TeammateAvatarAnimal {
  return typeof value === 'string' && (TEAMMATE_AVATAR_ANIMALS as readonly string[]).includes(value)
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

export function teammateAvatarAnimal(seed: string): TeammateAvatarAnimal {
  return TEAMMATE_AVATAR_ANIMALS[stableTeammateAvatarIndex(`${seed}:animal`, TEAMMATE_AVATAR_ANIMALS.length)]
}

export function teammateAvatarAutomaticColor(seed: string): string {
  return TEAMMATE_AVATAR_AUTOMATIC_COLORS[
    stableTeammateAvatarIndex(`${seed}:color`, TEAMMATE_AVATAR_AUTOMATIC_COLORS.length)
  ]
}

/**
 * 头色优先级与 OpenBot 一致：显式 color > hue 色盘 > seed 自动色。
 * 传入非法 hue/color 时退回自动色，避免坏数据渲染色值异常。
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

export interface TeammateAvatarProfile {
  animal: TeammateAvatarAnimal
  color: string
}

/**
 * seed → 动物/头色的完整派生，供渲染层直接使用。
 * 显式传入 animal 时覆盖 seed 派生值（用户在表单里手动挑选）。
 */
export function teammateAvatarProfile(
  seed: string,
  hue: TeammateAvatarHue | null,
  color: string | null = null,
  animal: TeammateAvatarAnimal | null = null,
): TeammateAvatarProfile {
  return {
    animal: isTeammateAvatarAnimal(animal) ? animal : teammateAvatarAnimal(seed),
    color: teammateAvatarHeadColor(seed, hue, color),
  }
}
