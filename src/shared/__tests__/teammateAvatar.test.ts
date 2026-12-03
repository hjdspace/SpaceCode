/**
 * 队友头像规则（参考 OpenBot 的 bloub 头像：seed → 形状/表情 + hue/color 覆盖色）。
 *
 * 只测纯函数：同一 seed 必须稳定，hue 与显式 color 的优先级明确。
 * 渲染样式交给组件与人工验收；素材一致性由预染色目录测试钉住。
 */
import { describe, expect, it } from 'vitest'
import {
  TEAMMATE_AVATAR_AUTOMATIC_COLORS,
  TEAMMATE_AVATAR_FACES,
  TEAMMATE_AVATAR_HUES,
  TEAMMATE_AVATAR_HUE_COLORS,
  TEAMMATE_AVATAR_PRETINTED_COLORS,
  TEAMMATE_AVATAR_SHAPES,
  isTeammateAvatarColor,
  isTeammateAvatarHue,
  isTeammateAvatarSeed,
  teammateAvatarAutomaticColor,
  teammateAvatarFace,
  teammateAvatarHeadColor,
  teammateAvatarProfile,
  teammateAvatarShape,
} from '../teammateAvatar'

describe('teammate avatar seed derivation', () => {
  it('derives the same shape and face for the same seed', () => {
    expect(teammateAvatarShape('teammate:tm-1')).toBe(teammateAvatarShape('teammate:tm-1'))
    expect(teammateAvatarFace('teammate:tm-1')).toBe(teammateAvatarFace('teammate:tm-1'))
    expect(teammateAvatarAutomaticColor('teammate:tm-1')).toBe(
      teammateAvatarAutomaticColor('teammate:tm-1'),
    )
  })

  it('spreads different seeds across the supported shapes and faces', () => {
    const seeds = Array.from({ length: 32 }, (_, index) => `teammate:seed-${index}`)
    const shapes = new Set(seeds.map((seed) => teammateAvatarShape(seed)))
    const faces = new Set(seeds.map((seed) => teammateAvatarFace(seed)))

    expect(shapes.size).toBeGreaterThan(3)
    expect(faces.size).toBeGreaterThan(3)
    for (const shape of shapes) expect(TEAMMATE_AVATAR_SHAPES).toContain(shape)
    for (const face of faces) expect(TEAMMATE_AVATAR_FACES).toContain(face)
  })
})

describe('teammate avatar color priority', () => {
  it('uses the automatic color when neither hue nor explicit color is set', () => {
    const color = teammateAvatarHeadColor('teammate:tm-1', null)
    expect(color).toMatch(/^#[0-9a-f]{6}$/)
    expect(color).toBe(teammateAvatarAutomaticColor('teammate:tm-1'))
  })

  it('prefers the hue palette over the automatic color', () => {
    expect(teammateAvatarHeadColor('teammate:tm-1', 215)).toBe(TEAMMATE_AVATAR_HUE_COLORS[215])
    expect(teammateAvatarHeadColor('teammate:tm-1', 320)).toBe(TEAMMATE_AVATAR_HUE_COLORS[320])
  })

  it('lets an explicit color override the hue palette', () => {
    expect(teammateAvatarHeadColor('teammate:tm-1', 215, '#123456')).toBe('#123456')
  })

  it('derives shape, expression and color together', () => {
    const profile = teammateAvatarProfile('teammate:tm-1', 215)
    expect(profile.shape).toBe(teammateAvatarShape('teammate:tm-1'))
    expect(profile.expression).toBe(teammateAvatarFace('teammate:tm-1'))
    expect(profile.color).toBe(TEAMMATE_AVATAR_HUE_COLORS[215])
  })
})

describe('teammate avatar value guards', () => {
  it('accepts OpenBot-style avatar seeds and the fixed hue palette', () => {
    expect(isTeammateAvatarSeed('teammate:abc-123')).toBe(true)
    expect(isTeammateAvatarSeed('First Bot')).toBe(false)
    expect(isTeammateAvatarSeed('')).toBe(false)

    for (const hue of TEAMMATE_AVATAR_HUES) expect(isTeammateAvatarHue(hue)).toBe(true)
    expect(isTeammateAvatarHue(12)).toBe(false)
    expect(isTeammateAvatarHue('215')).toBe(false)
  })

  it('accepts only six-digit lowercase hex avatar colors', () => {
    expect(isTeammateAvatarColor('#f27ba5')).toBe(true)
    expect(isTeammateAvatarColor('#ABCDEF')).toBe(false)
    expect(isTeammateAvatarColor('blue')).toBe(false)
  })

  it('keeps the pretinted asset set in sync with the hue palette', () => {
    // scripts/generate-bloub-assets.mjs 按 TEAMMATE_AVATAR_PRETINTED_COLORS 生成
    // public/bloub/<hex>/，两边必须完全一致，否则对应颜色的头像会整只不可见。
    expect(TEAMMATE_AVATAR_PRETINTED_COLORS).toHaveLength(TEAMMATE_AVATAR_HUES.length)
    expect(new Set(TEAMMATE_AVATAR_PRETINTED_COLORS).size).toBe(TEAMMATE_AVATAR_HUES.length)
    for (const hue of TEAMMATE_AVATAR_HUES) {
      expect(TEAMMATE_AVATAR_PRETINTED_COLORS).toContain(TEAMMATE_AVATAR_HUE_COLORS[hue])
    }
    for (const color of TEAMMATE_AVATAR_AUTOMATIC_COLORS) {
      expect(TEAMMATE_AVATAR_PRETINTED_COLORS).toContain(color)
    }
  })
})
