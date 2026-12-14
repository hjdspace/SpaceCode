// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import {
  defaultBrowserEnvironment,
  normalizeBrowserUrl,
  persistedTabUrl,
  storedTabFromRaw,
  type StoredBrowserTab,
} from '../browserState'
import { readBrowserState, writeBrowserState } from '../browserStateStore'

describe('normalizeBrowserUrl', () => {
  it('补全协议与主机名', () => {
    expect(normalizeBrowserUrl('example.com')).toBe('https://example.com/')
    expect(normalizeBrowserUrl('localhost:3000/app')).toBe('http://localhost:3000/app')
    expect(normalizeBrowserUrl('  https://a.b/path?q=1  ')).toBe('https://a.b/path?q=1')
  })

  it('拒绝非 http(s) 与空输入', () => {
    expect(normalizeBrowserUrl('')).toBeNull()
    expect(normalizeBrowserUrl('file:///etc/passwd')).toBeNull()
    expect(normalizeBrowserUrl('javascript:alert(1)')).toBeNull()
    expect(normalizeBrowserUrl('ftp://x')).toBeNull()
  })
})

describe('persistedTabUrl', () => {
  it('只持久化 http(s) 地址', () => {
    expect(persistedTabUrl('https://a.b/page#x')).toBe('https://a.b/page#x')
    expect(persistedTabUrl('chrome-error://chromewebdata/')).toBeNull()
    expect(persistedTabUrl('about:blank')).toBeNull()
  })
})

describe('storedTabFromRaw（版本化校验与降级）', () => {
  const base: StoredBrowserTab = {
    id: 'tab-1',
    url: 'https://example.com/',
    ownerSessionId: 'session-1',
    createdAt: 1000,
  }

  it('合法条目原样通过', () => {
    expect(storedTabFromRaw(base)).toEqual(base)
  })

  it('环境校验失败时丢环境、保留 tab（issue 验收口径）', () => {
    const raw = { ...base, environment: { colorScheme: 'neon', reducedMotion: 'yes' } }
    const tab = storedTabFromRaw(raw)
    expect(tab).not.toBeNull()
    expect(tab!.environment).toBeUndefined()
  })

  it('合法环境保留', () => {
    const raw = { ...base, environment: { colorScheme: 'dark', reducedMotion: true } }
    const tab = storedTabFromRaw(raw)
    expect(tab!.environment).toEqual({ colorScheme: 'dark', reducedMotion: true })
  })

  it('缺 id / 坏 url / 坏 owner 直接丢条目', () => {
    expect(storedTabFromRaw({ ...base, id: '' })).toBeNull()
    expect(storedTabFromRaw({ ...base, url: 'javascript:alert(1)' })).toBeNull()
    expect(storedTabFromRaw({ ...base, ownerSessionId: 42 })).toBeNull()
    expect(storedTabFromRaw({ id: 1 })).toBeNull()
  })
})

describe('readBrowserState / writeBrowserState', () => {
  it('文件不存在返回空状态', () => {
    const dir = mkdtempSync(join(tmpdir(), 'sc-browser-state-'))
    try {
      const state = readBrowserState(join(dir, 'spacecode-browser-state-v1.json'))
      expect(state.version).toBe(1)
      expect(state.tabs).toEqual([])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('写后读往返一致', () => {
    const dir = mkdtempSync(join(tmpdir(), 'sc-browser-state-'))
    try {
      const path = join(dir, 'spacecode-browser-state-v1.json')
      const tab: StoredBrowserTab = {
        id: 'tab-9',
        url: 'https://example.com/page',
        ownerSessionId: 's-1',
        createdAt: 5,
        title: 'Example',
      }
      writeBrowserState(path, { version: 1, activeTabId: 'tab-9', tabs: [tab] })
      const state = readBrowserState(path)
      expect(state.activeTabId).toBe('tab-9')
      expect(state.tabs).toEqual([tab])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('损坏文件降级为空状态并保留原文件（不覆盖，便于事后取证）', () => {
    const dir = mkdtempSync(join(tmpdir(), 'sc-browser-state-'))
    try {
      const path = join(dir, 'spacecode-browser-state-v1.json')
      writeFileSync(path, '{ not json !!', 'utf-8')
      const state = readBrowserState(path)
      expect(state.tabs).toEqual([])
      expect(readFileSync(path, 'utf-8')).toBe('{ not json !!')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('非法条目被过滤，非法环境只丢环境；未知版本整体按损坏处理', () => {
    const dir = mkdtempSync(join(tmpdir(), 'sc-browser-state-'))
    try {
      const path = join(dir, 'spacecode-browser-state-v1.json')
      writeFileSync(
        path,
        JSON.stringify({
          version: 1,
          activeTabId: 'tab-2',
          tabs: [
            { id: 'tab-2', url: 'https://ok.example/', ownerSessionId: 's', createdAt: 1, environment: { colorScheme: 'dark', reducedMotion: false } },
            { id: 'tab-3', url: 'http://plain.example/', ownerSessionId: 's', createdAt: 2, environment: { colorScheme: 'bogus' } },
            'garbage',
          ],
        }),
        'utf-8',
      )
      const state = readBrowserState(path)
      expect(state.version).toBe(1)
      expect(state.tabs).toHaveLength(2)
      expect(state.tabs[0]!.environment).toEqual({ colorScheme: 'dark', reducedMotion: false })
      expect(state.tabs[1]!.environment).toBeUndefined()

      // 未来版本的文件不读也不覆盖：新版应用写的数据不能被旧版应用抹掉
      writeFileSync(path, JSON.stringify({ version: 99, tabs: [] }), 'utf-8')
      expect(readBrowserState(path).tabs).toEqual([])
      expect(JSON.parse(readFileSync(path, 'utf-8')).version).toBe(99)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('defaultBrowserEnvironment', () => {
  it('默认跟随系统', () => {
    expect(defaultBrowserEnvironment()).toEqual({ colorScheme: 'system', reducedMotion: false })
  })
})
