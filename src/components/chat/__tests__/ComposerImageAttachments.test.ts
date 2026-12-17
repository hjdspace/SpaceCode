import { describe, it, expect } from 'vitest'
import { mount } from '@vue/test-utils'
import { createI18n } from 'vue-i18n'
import ComposerImageAttachments from '../ComposerImageAttachments.vue'
import zhCN from '@/i18n/locales/zh-CN'
import enUS from '@/i18n/locales/en-US'
import type { ImageAttachment } from '@/types'

const i18n = createI18n({
  legacy: false,
  locale: 'zh-CN',
  fallbackLocale: 'en-US',
  messages: { 'zh-CN': zhCN, 'en-US': enUS },
})

function image(overrides: Partial<ImageAttachment> = {}): ImageAttachment {
  return {
    id: 'img-1',
    name: 'image.png',
    type: 'image',
    mimeType: 'image/png',
    previewUrl: 'data:image/png;base64,AAA',
    data: 'data:image/png;base64,AAA',
    ...overrides,
  }
}

function mountList(images: ImageAttachment[]) {
  return mount(ComposerImageAttachments, {
    props: { images },
    global: { plugins: [i18n] },
  })
}

describe('ComposerImageAttachments', () => {
  it('每张图片渲染一个缩略图，src 与 alt 跟随附件', () => {
    const images = [image(), image({ id: 'img-2', name: 'b.png', previewUrl: 'data:image/png;base64,BBB' })]
    const wrapper = mountList(images)

    const thumbs = wrapper.findAll('.composer-image-thumb img')
    expect(thumbs).toHaveLength(2)
    expect(thumbs[0].attributes('src')).toBe('data:image/png;base64,AAA')
    expect(thumbs[0].attributes('alt')).toBe('image.png')
    expect(thumbs[1].attributes('src')).toBe('data:image/png;base64,BBB')
  })

  it('previewUrl 缺失时回退到 data', () => {
    const wrapper = mountList([image({ previewUrl: '', data: 'data:image/png;base64,FALLBACK' })])

    expect(wrapper.find('.composer-image-thumb img').attributes('src')).toBe('data:image/png;base64,FALLBACK')
  })

  it('点击缩略图派发 preview，携带完整附件', async () => {
    const img = image()
    const wrapper = mountList([img])

    await wrapper.find('.composer-image-thumb').trigger('click')

    expect(wrapper.emitted('preview')?.[0]).toEqual([img])
  })

  it('点击移除按钮派发 remove(id)，且不触发 preview', async () => {
    const wrapper = mountList([image({ id: 'img-9' })])

    await wrapper.find('.composer-image-remove').trigger('click')

    expect(wrapper.emitted('remove')?.[0]).toEqual(['img-9'])
    expect(wrapper.emitted('preview')).toBeUndefined()
  })
})
