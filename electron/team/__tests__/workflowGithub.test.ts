// @vitest-environment node
import { describe, expect, it, vi } from 'vitest'
import { WorkflowGithubConnector } from '../workflowGithub'

function response(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
}

function connector(fetchImpl: typeof fetch) {
  const writeToken = vi.fn()
  const clearToken = vi.fn()
  const openExternal = vi.fn()
  return {
    client: new WorkflowGithubConnector({
      readToken: () => 'test-token',
      writeToken,
      clearToken,
      openExternal,
      fetchImpl,
    }),
    writeToken,
    clearToken,
    openExternal,
  }
}

describe('WorkflowGithubConnector', () => {
  it('loads the account and repositories from GitHub', async () => {
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(response({ login: 'octocat' }))
      .mockResolvedValueOnce(response([{ full_name: 'octo/hello', private: true }]))
    const { client } = connector(fetchImpl)

    await expect(client.state()).resolves.toMatchObject({
      connected: true,
      login: 'octocat',
      repositories: [{ fullName: 'octo/hello', private: true }],
    })
    expect(fetchImpl).toHaveBeenCalledTimes(2)
  })

  it('normalizes recent issue events for workflow inputs', async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(response([
      {
        type: 'PushEvent',
        payload: {},
      },
      {
        type: 'IssuesEvent',
        created_at: '2026-12-14T00:00:00Z',
        actor: { login: 'octocat' },
        payload: {
          action: 'opened',
          issue: { number: 42, title: 'A useful issue', body: 'Details', html_url: 'https://github.com/octo/hello/issues/42' },
        },
      },
    ]))
    const { client } = connector(fetchImpl)

    const input = JSON.parse(await client.latestEvent('octo/hello', 'issue.opened')) as Record<string, unknown>
    expect(input).toMatchObject({
      event: 'IssuesEvent',
      action: 'opened',
      repository: 'octo/hello',
      actor: 'octocat',
      item: { number: 42, title: 'A useful issue' },
    })
    expect(fetchImpl.mock.calls[0][0]).toContain('/repos/octo/hello/events')
  })

  it('posts workflow comments to the event issue', async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(response({ id: 1 }))
    const { client } = connector(fetchImpl)

    await expect(client.sendOutput({
      repository: 'octo/hello',
      action: 'comment',
      issueNumber: 42,
      body: 'Workflow reply',
    })).resolves.toBe('Commented on #42')
    expect(fetchImpl.mock.calls[0][0]).toContain('/repos/octo/hello/issues/42/comments')
    expect(fetchImpl.mock.calls[0][1]?.body).toBe(JSON.stringify({ body: 'Workflow reply' }))
  })
})
