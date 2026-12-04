/**
 * 队友头像规则（PA-04 #133，直接沿用 OpenBot 的 bloub 头像数据语义）。
 *
 * 形状与表情 id 与 `@norbert_bodziony/bloub` 的目录一一对应（cercle/galet/…
 * 与 neutre/attentif/…），渲染由 `TeammateAvatar.vue` 调用该库的 PlushBot 完成。
 * 头色按 OpenBot 的 HUE_COLORS 固定成 10 色盘：PlushBot 的 webp 素材在
 * file:// 下无法走运行时 canvas 染色，`scripts/generate-bloub-assets.mjs`
 * 会按这 10 个颜色预染色素材到 `public/bloub/<hex>/`，因此显式 color 只接受
 * 这组色值，其余退回 hue/自动色。
 *
 * 本模块保持纯数据（不 import bloub）：electron 主进程的校验与单元测试都依赖它。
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

/** 预染色素材已覆盖的颜色；显式 color 超出此集合时渲染会退回 hue/自动色。 */
export const TEAMMATE_AVATAR_PRETINTED_COLORS: readonly string[] = Object.values(TEAMMATE_AVATAR_HUE_COLORS)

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

/** 与 bloub 的 PlushShapeId 对应（不含没有毛毡素材的 goutte）。 */
export const TEAMMATE_AVATAR_SHAPES = [
  'cercle',
  'galet',
  'squircle',
  'capsule',
  'triangle',
  'hexagone',
  'nuage',
  'carre',
  'losange',
  'pentagone',
  'fantome',
  'meduse',
  'poulpe',
] as const
export type TeammateAvatarShape = (typeof TEAMMATE_AVATAR_SHAPES)[number]

/** 与 bloub 的 ExpressionId 对应。 */
export const TEAMMATE_AVATAR_FACES = [
  'neutre',
  'attentif',
  'surpris',
  'excite',
  'heureux',
  'hilare',
  'colere',
  'triste',
  'effraye',
  'mefiant',
  'confus',
  'curieux',
  'fier',
  'timide',
  'blase',
  'somnolent',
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

export function isTeammateAvatarShape(value: unknown): value is TeammateAvatarShape {
  return typeof value === 'string' && (TEAMMATE_AVATAR_SHAPES as readonly string[]).includes(value)
}

export function isTeammateAvatarFace(value: unknown): value is TeammateAvatarFace {
  return typeof value === 'string' && (TEAMMATE_AVATAR_FACES as readonly string[]).includes(value)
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
  return TEAMMATE_AVATAR_FACES[stableTeammateAvatarIndex(`${seed}:expression`, TEAMMATE_AVATAR_FACES.length)]
}

export function teammateAvatarAutomaticColor(seed: string): string {
  return TEAMMATE_AVATAR_AUTOMATIC_COLORS[
    stableTeammateAvatarIndex(`${seed}:color`, TEAMMATE_AVATAR_AUTOMATIC_COLORS.length)
  ]
}

/**
 * 头色优先级与 OpenBot 一致：显式 color > hue 色盘 > seed 自动色。
 * 传入非法 hue/color 时退回自动色，避免坏数据渲染成无法染色素材的头像。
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
  shape: TeammateAvatarShape
  expression: TeammateAvatarFace
  color: string
}

/**
 * seed → 形状/表情/头色的完整派生，供渲染层直接喂给 PlushBot。
 * 显式传入 shape/expression 时覆盖 seed 派生值（用户在表单里手动挑选）。
 */
export function teammateAvatarProfile(
  seed: string,
  hue: TeammateAvatarHue | null,
  color: string | null = null,
  shape: TeammateAvatarShape | null = null,
  expression: TeammateAvatarFace | null = null,
): TeammateAvatarProfile {
  return {
    shape: isTeammateAvatarShape(shape) ? shape : teammateAvatarShape(seed),
    expression: isTeammateAvatarFace(expression) ? expression : teammateAvatarFace(seed),
    color: teammateAvatarHeadColor(seed, hue, color),
  }
}
