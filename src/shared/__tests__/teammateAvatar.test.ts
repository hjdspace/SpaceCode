/**
 * 队友头像规则：seed → 动物 + hue/color 覆盖色。
 *
 * 只测纯函数：同一 seed 必须稳定，hue 与显式 color 的优先级明确。
 * 渲染样式交给组件与人工验收；规格完整性由 src/lib/avatar/__tests__ 钉住。
 */
import { describe, expect, it } from 'vitest'
import {
  TEAMMATE_AVATAR_ANIMALS,
  TEAMMATE_AVATAR_AUTOMATIC_COLORS,
  TEAMMATE_AVATAR_HUES,
  TEAMMATE_AVATAR_HUE_COLORS,
  isTeammateAvatarAnimal,
  isTeammateAvatarColor,
  isTeammateAvatarHue,
  isTeammateAvatarSeed,
  teammateAvatarAnimal,
  teammateAvatarAutomaticColor,
  teammateAvatarHeadColor,
  teammateAvatarProfile,
} from '../teammateAvatar'

describe('teammate avatar seed derivation', () => {
  it('derives the same animal and color for the same seed', () => {
    expect(teammateAvatarAnimal('teammate:tm-1')).toBe(teammateAvatarAnimal('teammate:tm-1'))
    expect(teammateAvatarAutomaticColor('teammate:tm-1')).toBe(
      teammateAvatarAutomaticColor('teammate:tm-1'),
    )
  })

  it('spreads different seeds across the supported animals', () => {
    const seeds = Array.from({ length: 64 }, (_, index) => `teammate:seed-${index}`)
    const animals = new Set(seeds.map((seed) => teammateAvatarAnimal(seed)))

    expect(animals.size).toBeGreaterThan(6)
    for (const animal of animals) expect(TEAMMATE_AVATAR_ANIMALS).toContain(animal)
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

  it('derives animal and color together', () => {
    const profile = teammateAvatarProfile('teammate:tm-1', 215)
    expect(profile.animal).toBe(teammateAvatarAnimal('teammate:tm-1'))
    expect(profile.color).toBe(TEAMMATE_AVATAR_HUE_COLORS[215])
  })

  it('lets an explicit animal override the seed derivation', () => {
    const profile = teammateAvatarProfile('teammate:tm-1', null, null, 'koala')
    expect(profile.animal).toBe('koala')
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

  it('accepts only the supported animal ids', () => {
    for (const animal of TEAMMATE_AVATAR_ANIMALS) expect(isTeammateAvatarAnimal(animal)).toBe(true)
    expect(isTeammateAvatarAnimal('unicorn')).toBe(false)
    expect(isTeammateAvatarAnimal('')).toBe(false)
    expect(isTeammateAvatarAnimal(null)).toBe(false)
  })

  it('keeps the automatic palette inside the hue palette', () => {
    const hueColors = new Set(Object.values(TEAMMATE_AVATAR_HUE_COLORS))
    for (const color of TEAMMATE_AVATAR_AUTOMATIC_COLORS) expect(hueColors).toContain(color)
  })
})
