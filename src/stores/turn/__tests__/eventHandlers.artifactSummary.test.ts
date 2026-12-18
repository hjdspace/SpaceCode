// @vitest-environment jsdom
/**
 * 回合产物收集 — `result` 事件结算后写 message.metadata.artifacts。
 *
 * 这张卡片是用户找回 agent 生成文件（例如 python 脚本写出的 xlsx）的唯一入口。
 * 它曾经只在 `mode === 'work'` 时收集，于是 design / code 会话里的产物彻底
 * 没有入口。这里按会话模式钉住四件事：
 *  - 任何模式都会收集，只要会话有工作目录
 *  - 所有模式都要求主进程连工作区一起扫（officecli 技能族没有 outputs/ 约定，
 *    LLM 会把表格写在工作目录任意位置）
 *  - 只收本轮时间窗内被写入的文件，历史文件不算本轮产物
 *  - 只在本轮有写入行为（Write/Bash/子代理/内置生图）时才收集 —— 收集按 mtime
 *    窗口归因，纯读回合会把工作区里别人写的文件误挂成"本轮产物"
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { useChatSessionStore } from '@/stores/chatSession'

const WORKING_DIR = 'D:\\doc\\AI\\ws'

function makeFakeApi(list: ReturnType<typeof vi.fn>) {
  const handlers: Record<string, (...args: any[]) => void> = {}
  const noopSubscribe = (key: string) => (cb: any) => {
    handlers[key] = cb
    return () => {}
  }
  return {
    claudeCode: {
      onStreamEvent: noopSubscribe('onStreamEvent'),
      onAssistant: noopSubscribe('onAssistant'),
      onToolUse: noopSubscribe('onToolUse'),
      onToolResult: noopSubscribe('onToolResult'),
      onUser: noopSubscribe('onUser'),
      onSystem: noopSubscribe('onSystem'),
      onResult: noopSubscribe('onResult'),
      onExit: noopSubscribe('onExit'),
      onError: noopSubscribe('onError'),
      onPermissionRequest: noopSubscribe('onPermissionRequest'),
      onPermissionRequestCancelled: noopSubscribe('onPermissionRequestCancelled'),
      sendMessage: vi.fn().mockResolvedValue(undefined),
      abort: vi.fn().mockResolvedValue(undefined),
      allowPermission: vi.fn().mockResolvedValue(undefined),
      denyPermission: vi.fn().mockResolvedValue(undefined),
      submitToolAnswer: vi.fn().mockResolvedValue(undefined),
      skipToolAnswer: vi.fn().mockResolvedValue(undefined),
    },
    artifacts: { list },
    image: { save: vi.fn() },
    trace: { event: vi.fn() },
    _handlers: handlers,
  }
}

function artifact(name: string, mtime: number) {
  return { name, path: `${WORKING_DIR}\\${name}`, ext: name.split('.').pop()!, size: 1024, mtime }
}

function assistantOf(sessionId: string) {
  return useChatSessionStore()
    .getSessionMessages(sessionId)
    .find(m => m.role === 'assistant')
}

/** 跑一个完整回合：message_start → [可选写入工具] → result 结算。 */
function settleTurn(
  sessionId: string,
  fake: ReturnType<typeof makeFakeApi>,
  writer?: { id: string; name: string; input: Record<string, unknown> },
) {
  fake._handlers.onStreamEvent({
    sessionId,
    data: { type: 'message_start', message: { model: 'test-model' } },
  })
  if (writer) {
    fake._handlers.onToolUse({ sessionId, data: writer })
    fake._handlers.onUser({
      sessionId,
      data: { message: { content: [{ type: 'tool_result', tool_use_id: writer.id, is_error: false, content: 'ok' }] } },
    })
  }
  fake._handlers.onResult({
    sessionId,
    data: { result: '已生成考勤表', usage: { input_tokens: 1, output_tokens: 1 } },
  })
}

/** 产物是结算后异步补写的，等到它出现在消息上为止。 */
async function waitForArtifacts(sessionId: string) {
  await vi.waitFor(() => {
    expect(assistantOf(sessionId)?.metadata?.artifacts).toBeDefined()
  })
}

async function setupSession(mode: 'work' | 'design' | 'code', list: ReturnType<typeof vi.fn>) {
  const fake = makeFakeApi(list)
  const { useTurnStore } = await import('@/stores/turn')
  useTurnStore(fake as any)
  const sessionStore = useChatSessionStore()
  const session = sessionStore.createSession('Test', WORKING_DIR, `sess-${mode}`)
  session.mode = mode
  sessionStore.currentSessionId = `sess-${mode}`
  sessionStore.addMessage({ role: 'user', content: '做一个考勤表' }, `sess-${mode}`)
  return fake
}

beforeEach(() => {
  setActivePinia(createPinia())
})

describe('回合产物收集', () => {
  it.each(['design', 'code'] as const)(
    '%s 会话把本轮写出的交付物挂到助手消息上，并要求扫工作区',
    async (mode) => {
      const list = vi.fn().mockResolvedValue({ artifacts: [artifact('考勤表.xlsx', Date.now())] })
      const fake = await setupSession(mode, list)

      settleTurn(`sess-${mode}`, fake, { id: 'tw-1', name: 'Write', input: { file_path: `${WORKING_DIR}\\考勤表.xlsx` } })
      await waitForArtifacts(`sess-${mode}`)

      expect(list).toHaveBeenCalledWith(WORKING_DIR, { scanWorkspaceRoot: true, filterGitignored: true })
      expect(assistantOf(`sess-${mode}`)?.metadata?.artifacts?.map(a => a.name)).toEqual(['考勤表.xlsx'])
    },
  )

  it('work 会话也扫工作区根目录 —— officecli 技能没有 outputs/ 约定', async () => {
    const list = vi.fn().mockResolvedValue({ artifacts: [artifact('deck.pptx', Date.now())] })
    const fake = await setupSession('work', list)

    settleTurn('sess-work', fake, { id: 'tw-2', name: 'Write', input: { file_path: `${WORKING_DIR}\\deck.pptx` } })
    await waitForArtifacts('sess-work')

    expect(list).toHaveBeenCalledWith(WORKING_DIR, { scanWorkspaceRoot: true, filterGitignored: true })
  })

  it('本轮之前就在的文件不算本轮产物', async () => {
    const stale = artifact('old-index.html', Date.now() - 60 * 60 * 1000)
    const list = vi.fn().mockResolvedValue({ artifacts: [stale] })
    const fake = await setupSession('code', list)

    settleTurn('sess-code', fake, { id: 'tw-3', name: 'Write', input: { file_path: `${WORKING_DIR}\\note.md` } })
    await vi.waitFor(() => expect(list).toHaveBeenCalled())
    // 收集确实跑过了，只是时间窗把它挡在卡片之外
    await new Promise(resolve => setTimeout(resolve, 50))

    expect(assistantOf('sess-code')?.metadata?.artifacts).toBeUndefined()
  })

  it('纯读回合（无写入行为）不收集产物 —— 哪怕工作区窗口内有别人写的新文件', async () => {
    // 多会话共享工作区时，并行会话/进程在时间窗内写出的交付物（如 bloub 素材）
    // 会被 mtime 窗口扫到；没有写入行为的回合不能把它们挂成"本轮产物"。
    const list = vi.fn().mockResolvedValue({ artifacts: [artifact('forme-hexagone.webp', Date.now())] })
    const fake = await setupSession('code', list)

    fake._handlers.onStreamEvent({
      sessionId: 'sess-code',
      data: { type: 'message_start', message: { model: 'test-model' } },
    })
    fake._handlers.onToolUse({
      sessionId: 'sess-code',
      data: { id: 'tu-read', name: 'Read', input: { file_path: `${WORKING_DIR}\\README.md` } },
    })
    fake._handlers.onUser({
      sessionId: 'sess-code',
      data: { message: { content: [{ type: 'tool_result', tool_use_id: 'tu-read', is_error: false, content: 'ok' }] } },
    })
    fake._handlers.onResult({
      sessionId: 'sess-code',
      data: { result: '检查完了', usage: { input_tokens: 1, output_tokens: 1 } },
    })

    await new Promise(resolve => setTimeout(resolve, 50))
    expect(list).not.toHaveBeenCalled()
    expect(assistantOf('sess-code')?.metadata?.artifacts).toBeUndefined()
  })

  // 内置生图工具的结果就是产物：主进程直接写 outputs/imagegen/，一轮里可能只有
  // ToolSearch + 生图两个调用。曾经这种回合被判成"没有写者"而不扫工作区，卡片
  // 永远不出现，图片反而被同目录下一轮收口的并行会话按 mtime 窗口认领。
  it('只调内置生图工具的回合也收集产物', async () => {
    const images = [artifact('sbot-avatar.png', Date.now()), artifact('sbot-avatar-2.png', Date.now())]
    const list = vi.fn().mockResolvedValue({ artifacts: images })
    const fake = await setupSession('code', list)

    settleTurn('sess-code', fake, {
      id: 'tw-img-1',
      name: 'mcp__spacecode-imagegen__generate_batch',
      input: { prompts: ['a', 'b'] },
    })
    await waitForArtifacts('sess-code')

    expect(assistantOf('sess-code')?.metadata?.artifacts?.map(a => a.name)).toEqual([
      'sbot-avatar.png',
      'sbot-avatar-2.png',
    ])
  })

  it('被 ExecuteExtraTool 包裹的生图调用同样算写者', async () => {
    const image = artifact('cover.png', Date.now())
    const list = vi.fn().mockResolvedValue({ artifacts: [image] })
    const fake = await setupSession('code', list)

    settleTurn('sess-code', fake, {
      id: 'tw-img-2',
      name: 'ExecuteExtraTool',
      input: { tool_name: 'mcp__spacecode-imagegen__generate_image', params: { prompt: 'a' } },
    })
    await waitForArtifacts('sess-code')

    expect(assistantOf('sess-code')?.metadata?.artifacts?.map(a => a.name)).toEqual(['cover.png'])
  })
})

// mtime 窗口归因是全局的，没有"谁写的"概念：同一工作目录下并行会话/进程
// 写出的文件，谁收口谁认领，同一份文件会被挂到多个会话的产物卡片上。
// 同一路径同一 mtime = 同一次写入，只归第一个认领的会话。
describe('跨会话产物去重', () => {
  async function setupTwoSessions(list: ReturnType<typeof vi.fn>) {
    const fake = makeFakeApi(list)
    const { useTurnStore } = await import('@/stores/turn')
    useTurnStore(fake as any)
    const sessionStore = useChatSessionStore()
    sessionStore.createSession('A', WORKING_DIR, 'sess-a')
    sessionStore.createSession('B', WORKING_DIR, 'sess-b')
    sessionStore.addMessage({ role: 'user', content: '做个报表' }, 'sess-a')
    sessionStore.addMessage({ role: 'user', content: '也做个报表' }, 'sess-b')
    return fake
  }

  it('其他会话已认领的同一次写入（同路径同 mtime）不再挂到本会话', async () => {
    // 必须落在回合 mtime 窗口内（>= turnStart - 1000），所以现取
    const sharedMtime = Date.now()
    const shared = artifact('report.xlsx', sharedMtime)
    const list = vi.fn()
      // 会话 A 收集：认领共享文件
      .mockResolvedValueOnce({ artifacts: [shared] })
      // 会话 B 收集：mtime 窗口把同一份文件又扫进来，还带了自己的新文件
      .mockResolvedValueOnce({ artifacts: [shared, artifact('only-b.xlsx', sharedMtime)] })
    const fake = await setupTwoSessions(list)

    settleTurn('sess-a', fake, { id: 'tw-a', name: 'Write', input: { file_path: `${WORKING_DIR}\\report.xlsx` } })
    await waitForArtifacts('sess-a')
    expect(assistantOf('sess-a')?.metadata?.artifacts?.map(a => a.name)).toEqual(['report.xlsx'])

    settleTurn('sess-b', fake, { id: 'tw-b', name: 'Write', input: { file_path: `${WORKING_DIR}\\only-b.xlsx` } })
    await waitForArtifacts('sess-b')

    expect(assistantOf('sess-b')?.metadata?.artifacts?.map(a => a.name)).toEqual(['only-b.xlsx'])
  })

  it('同一路径被重新生成（mtime 变化）时仍算本会话产物', async () => {
    const sharedMtime = Date.now()
    const first = artifact('report.xlsx', sharedMtime)
    const rewritten = artifact('report.xlsx', sharedMtime + 60_000)
    const list = vi.fn()
      .mockResolvedValueOnce({ artifacts: [first] })
      .mockResolvedValueOnce({ artifacts: [rewritten] })
    const fake = await setupTwoSessions(list)

    settleTurn('sess-a', fake, { id: 'tw-a2', name: 'Write', input: { file_path: `${WORKING_DIR}\\report.xlsx` } })
    await waitForArtifacts('sess-a')

    settleTurn('sess-b', fake, { id: 'tw-b2', name: 'Write', input: { file_path: `${WORKING_DIR}\\report.xlsx` } })
    await waitForArtifacts('sess-b')

    expect(assistantOf('sess-b')?.metadata?.artifacts?.map(a => a.mtime)).toEqual([sharedMtime + 60_000])
  })

  it('不同工作目录的会话互不干扰', async () => {
    const otherDir = 'D:\\doc\\AI\\other-ws'
    const list = vi.fn().mockResolvedValue({ artifacts: [artifact('report.xlsx', Date.now())] })
    const fake = makeFakeApi(list)
    const { useTurnStore } = await import('@/stores/turn')
    useTurnStore(fake as any)
    const sessionStore = useChatSessionStore()
    sessionStore.createSession('A', WORKING_DIR, 'sess-a')
    sessionStore.createSession('B', otherDir, 'sess-b')
    sessionStore.addMessage({ role: 'user', content: '做个报表' }, 'sess-a')
    sessionStore.addMessage({ role: 'user', content: '也做个报表' }, 'sess-b')

    settleTurn('sess-a', fake, { id: 'tw-a3', name: 'Write', input: { file_path: `${WORKING_DIR}\\report.xlsx` } })
    await waitForArtifacts('sess-a')

    settleTurn('sess-b', fake, { id: 'tw-b3', name: 'Write', input: { file_path: `${otherDir}\\report.xlsx` } })
    await waitForArtifacts('sess-b')

    // 会话 B 在自己的工作目录收集，路径不同，不受会话 A 认领影响
    expect(assistantOf('sess-b')?.metadata?.artifacts?.map(a => a.name)).toEqual(['report.xlsx'])
  })
})

// issue #40 问题 4：办公模式生成的 Excel 看不到右侧实时预览。
// 自动预览原来住在 ArtifactsPanel 里，而它只在产物 tab 挂载时存在 —— 没挂载就永远不打开。
describe('交付物自动进入右侧预览', () => {
  it('work 会话生成 xlsx 后直接开预览，不等用户点卡片，且默认 watch 实时模式', async () => {
    const xlsx = artifact('考勤表.xlsx', Date.now())
    const list = vi.fn().mockResolvedValue({ artifacts: [xlsx] })
    const fake = await setupSession('work', list)
    const { useAppStore } = await import('@/stores/app')

    settleTurn('sess-work', fake, { id: 'tw-5', name: 'Write', input: { file_path: xlsx.path } })
    await vi.waitFor(() => expect(useAppStore().officePreviewFile).toBe(xlsx.path))

    expect(useAppStore().officePreviewFile).toBe(xlsx.path)
    // watch 模式由 officecli 实时服务器承载：LLM 编辑文档过程中右侧自动刷新
    expect(useAppStore().officePreviewMode).toBe('watch')
  })

  it('自动预览 pdf 时回退 html 模式（pdf 不支持 watch）', async () => {
    const pdf = artifact('简历.pdf', Date.now())
    const list = vi.fn().mockResolvedValue({ artifacts: [pdf] })
    const fake = await setupSession('work', list)
    const { useAppStore } = await import('@/stores/app')

    settleTurn('sess-work', fake, { id: 'tw-6', name: 'Write', input: { file_path: pdf.path } })
    await vi.waitFor(() => expect(useAppStore().officePreviewFile).toBe(pdf.path))

    expect(useAppStore().officePreviewMode).toBe('html')
  })

  it('一轮写出多个交付物时预览最新的那一个', async () => {
    const older = artifact('draft.xlsx', Date.now() - 5_000)
    const newer = artifact('final.xlsx', Date.now())
    const list = vi.fn().mockResolvedValue({ artifacts: [older, newer] })
    const fake = await setupSession('work', list)
    const { useAppStore } = await import('@/stores/app')

    settleTurn('sess-work', fake, { id: 'tw-7', name: 'Write', input: { file_path: newer.path } })
    await vi.waitFor(() => expect(useAppStore().officePreviewFile).toBe(newer.path))
  })

  it('design 会话不抢 DesignFileWorkspace 自己的预览区', async () => {
    const xlsx = artifact('spec.xlsx', Date.now())
    const list = vi.fn().mockResolvedValue({ artifacts: [xlsx] })
    const fake = await setupSession('design', list)
    const { useAppStore } = await import('@/stores/app')

    settleTurn('sess-design', fake, { id: 'tw-4', name: 'Write', input: { file_path: `${WORKING_DIR}\\spec.xlsx` } })
    await waitForArtifacts('sess-design')
    await new Promise(resolve => setTimeout(resolve, 30))

    expect(useAppStore().officePreviewFile).toBe('')
  })
})

// 创建即打开：officecli 技能没有输出目录约定，LLM 可能把表格写在工作目录根 ——
// 等 turn 结束的产物扫描再打开既滞后也可能扫不到（文件名不在交付物白名单时）。
// 工具刚完成就解析目标文件，立即送预览。
describe('工具完成即打开预览（不等回合结束）', () => {
  function sendToolUse(fake: ReturnType<typeof makeFakeApi>, sessionId: string, tool: { id: string; name: string; input: Record<string, unknown> }) {
    fake._handlers.onStreamEvent({
      sessionId,
      data: { type: 'message_start', message: { model: 'test-model' } },
    })
    fake._handlers.onToolUse({ sessionId, data: tool })
  }

  function sendToolSuccess(fake: ReturnType<typeof makeFakeApi>, sessionId: string, toolId: string) {
    fake._handlers.onUser({
      sessionId,
      data: { message: { content: [{ type: 'tool_result', tool_use_id: toolId, is_error: false, content: 'ok' }] } },
    })
  }

  it('Bash 跑 officecli create 表格 → 工具完成立即开 watch 预览', async () => {
    const fake = await setupSession('work', vi.fn().mockResolvedValue({ artifacts: [] }))
    const { useAppStore } = await import('@/stores/app')

    sendToolUse(fake, 'sess-work', {
      id: 'tu-1',
      name: 'Bash',
      input: { command: 'officecli create "考勤表.xlsx" --type workbook' },
    })
    sendToolSuccess(fake, 'sess-work', 'tu-1')

    await vi.waitFor(() => expect(useAppStore().officePreviewFile).toBe(`${WORKING_DIR}\\考勤表.xlsx`))
    expect(useAppStore().officePreviewMode).toBe('watch')
  })

  it('Write 写出 xlsx → 立即开预览', async () => {
    const fake = await setupSession('code', vi.fn().mockResolvedValue({ artifacts: [] }))
    const { useAppStore } = await import('@/stores/app')

    sendToolUse(fake, 'sess-code', {
      id: 'tu-2',
      name: 'Write',
      input: { file_path: 'D:\\doc\\AI\\ws\\报价单.xlsx' },
    })
    sendToolSuccess(fake, 'sess-code', 'tu-2')

    await vi.waitFor(() => expect(useAppStore().officePreviewFile).toBe('D:\\doc\\AI\\ws\\报价单.xlsx'))
  })

  it('失败的工具调用不触发预览', async () => {
    const fake = await setupSession('work', vi.fn().mockResolvedValue({ artifacts: [] }))
    const { useAppStore } = await import('@/stores/app')

    sendToolUse(fake, 'sess-work', {
      id: 'tu-3',
      name: 'Bash',
      input: { command: 'officecli create 报表.xlsx' },
    })
    fake._handlers.onUser({
      sessionId: 'sess-work',
      data: { message: { content: [{ type: 'tool_result', tool_use_id: 'tu-3', is_error: true, content: 'error' }] } },
    })
    await new Promise(resolve => setTimeout(resolve, 30))

    expect(useAppStore().officePreviewFile).toBe('')
  })

  it('同一文件只弹一次：工具已开预览，回合结算不再重复打开', async () => {
    const xlsx = artifact('考勤表.xlsx', Date.now())
    const list = vi.fn().mockResolvedValue({ artifacts: [xlsx] })
    const fake = await setupSession('work', list)
    const { useAppStore } = await import('@/stores/app')

    sendToolUse(fake, 'sess-work', {
      id: 'tu-4',
      name: 'Bash',
      input: { command: `officecli create "${WORKING_DIR}\\考勤表.xlsx"` },
    })
    sendToolSuccess(fake, 'sess-work', 'tu-4')
    await vi.waitFor(() => expect(useAppStore().officePreviewFile).toBe(xlsx.path))

    // result 结算走产物收集；文件已进 autoPreviewedPaths，不应再次打开
    fake._handlers.onResult({
      sessionId: 'sess-work',
      data: { result: '已生成考勤表', usage: { input_tokens: 1, output_tokens: 1 } },
    })
    await new Promise(resolve => setTimeout(resolve, 50))

    expect(useAppStore().officePreviewFile).toBe(xlsx.path)
  })
})
