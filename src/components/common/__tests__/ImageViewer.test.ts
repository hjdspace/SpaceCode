import { flushPromises, mount } from '@vue/test-utils'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import ImageViewer from '../ImageViewer.vue'

const probe = vi.hoisted(() => ({
  previewUrl: vi.fn(),
  artifactsOpen: vi.fn(),
  artifactsReveal: vi.fn(),
}))

vi.mock('@/services/electronAPI', () => ({
  api: {
    preview: { getUrl: (p: string) => probe.previewUrl(p) },
    artifacts: {
      open: (p: string) => probe.artifactsOpen(p),
      reveal: (p: string) => probe.artifactsReveal(p),
    },
  },
}))

vi.mock('vue-i18n', () => ({
  useI18n: () => ({ t: (key: string) => key }),
}))

beforeEach(() => {
  vi.clearAllMocks()
  probe.previewUrl.mockResolvedValue('http://127.0.0.1:1/token/sub/dir/shot.png')
})

describe('ImageViewer', () => {
  it('通过 preview server 的 URL 渲染图片', async () => {
    const wrapper = mount(ImageViewer, { props: { filePath: 'D:/out/shot.png' } })
    await flushPromises()
    expect(probe.previewUrl).toHaveBeenCalledWith('D:/out/shot.png')
    const img = wrapper.get('img')
    expect(img.attributes('src')).toBe('http://127.0.0.1:1/token/sub/dir/shot.png')
    // 默认适应面板
    expect(img.classes()).toContain('fit')
    wrapper.unmount()
  })

  it('拿不到预览 URL 时如实显示不可用，不挂空图', async () => {
    probe.previewUrl.mockResolvedValue(null)
    const wrapper = mount(ImageViewer, { props: { filePath: 'D:/out/shot.png' } })
    await flushPromises()
    expect(wrapper.find('img').exists()).toBe(false)
    expect(wrapper.text()).toContain('imageViewer.notAvailable')
    wrapper.unmount()
  })

  it('图片加载失败（URL 已拿到但 404）时切换到不可用态', async () => {
    const wrapper = mount(ImageViewer, { props: { filePath: 'D:/out/shot.png' } })
    await flushPromises()
    await wrapper.get('img').trigger('error')
    expect(wrapper.find('img').exists()).toBe(false)
    expect(wrapper.text()).toContain('imageViewer.notAvailable')
    wrapper.unmount()
  })

  it('切换文件时重新取 URL 并重置缩放', async () => {
    const wrapper = mount(ImageViewer, { props: { filePath: 'D:/out/a.png' } })
    await flushPromises()
    // 放大到 150%（脱离 fit）
    await wrapper.findAll('button')[1].trigger('click') // zoom in
    expect(wrapper.text()).toContain('125%')
    await wrapper.setProps({ filePath: 'D:/out/b.svg' })
    await flushPromises()
    expect(probe.previewUrl).toHaveBeenLastCalledWith('D:/out/b.svg')
    // 回到 fit + 100%
    expect(wrapper.get('img').classes()).toContain('fit')
    expect(wrapper.text()).toContain('100%')
    wrapper.unmount()
  })
})
