/**
 * 队友头像规则（参考 OpenBot 的 seed → 形状/表情 + hue/color 覆盖色）。
 *
 * 只测纯函数：同一 seed 必须稳定，hue 与显式 color 的优先级明确，
 * 脸部颜色在深/浅头色上都能读。渲染样式交给组件与人工验收。
 */
import { describe, expect, it } from 'vitest'
import {
  TEAMMATE_AVATAR_FACES,
  TEAMMATE_AVATAR_HUES,
  TEAMMATE_AVATAR_HUE_COLORS,
  TEAMMATE_AVATAR_SHAPES,
  isTeammateAvatarColor,
  isTeammateAvatarHue,
  isTeammateAvatarSeed,
  teammateAvatarAutomaticColor,
  teammateAvatarFace,
  teammateAvatarFaceColor,
  teammateAvatarHeadColor,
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
    const seeds = Array.from({ length: 24 }, (_, index) => `teammate:seed-${index}`)
    const shapes = new Set(seeds.map((seed) => teammateAvatarShape(seed)))
    const faces = new Set(seeds.map((seed) => teammateAvatarFace(seed)))

    expect(shapes.size).toBeGreaterThan(3)
    expect(faces.size).toBeGreaterThan(2)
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

  it('picks a readable face color for light and dark heads', () => {
    expect(teammateAvatarFaceColor('#ffffff')).toBe('#1f2329')
    expect(teammateAvatarFaceColor('#111111')).toBe('#ffffff')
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
})
