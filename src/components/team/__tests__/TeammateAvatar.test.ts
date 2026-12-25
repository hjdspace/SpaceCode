/**
 * 队友头像渲染：有自定义图片时用 <img>，否则按 seed/显式动物渲染毛毡动物图。
 */
import { describe, expect, it } from 'vitest'
import { mount } from '@vue/test-utils'
import TeammateAvatar from '../TeammateAvatar.vue'
import { teammateAvatarAnimal } from '@/shared/teammateAvatar'

describe('TeammateAvatar', () => {
  it('renders the custom image when a URL is given', () => {
    const wrapper = mount(TeammateAvatar, {
      props: { seed: 'teammate:tm-1', url: 'https://example.com/a.png' },
    })
    expect(wrapper.find('img.avatar-image').attributes('src')).toBe('https://example.com/a.png')
    expect(wrapper.find('.animal-avatar').exists()).toBe(false)
  })

  it('derives the animal from the seed when none is picked', () => {
    const wrapper = mount(TeammateAvatar, { props: { seed: 'teammate:tm-1' } })
    const avatar = wrapper.find('.animal-avatar')
    const animal = teammateAvatarAnimal('teammate:tm-1')
    expect(avatar.exists()).toBe(true)
    expect(avatar.attributes('data-animal')).toBe(animal)
    expect(avatar.find('img.aa-image').attributes('src')).toBe(`http://localhost:3000/avatars/${animal}.webp`)
  })

  it('lets an explicit animal override the seed derivation', () => {
    const wrapper = mount(TeammateAvatar, { props: { seed: 'teammate:tm-1', animal: 'koala' } })
    const avatar = wrapper.find('.animal-avatar')
    expect(avatar.attributes('data-animal')).toBe('koala')
    expect(avatar.find('img.aa-image').attributes('src')).toContain('avatars/koala.webp')
  })

  it('only animates when animated', () => {
    const still = mount(TeammateAvatar, { props: { seed: 'teammate:tm-1' } })
    expect(still.find('.animal-avatar').classes()).not.toContain('is-animated')

    const animated = mount(TeammateAvatar, { props: { seed: 'teammate:tm-1', animated: true } })
    expect(animated.find('.animal-avatar').classes()).toContain('is-animated')
  })
})
