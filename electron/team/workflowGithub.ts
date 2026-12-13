import { setTimeout as delay } from 'timers/promises'

const DEVICE_CODE_URL = 'https://github.com/login/device/code'
const ACCESS_TOKEN_URL = 'https://github.com/login/oauth/access_token'
const API_URL = 'https://api.github.com'
const DEVICE_GRANT = 'urn:ietf:params:oauth:grant-type:device_code'
const CLIENT_ID = 'Ov23liy70dXxRSWb0uHP'

export interface WorkflowGithubRepository {
  fullName: string
  private: boolean
}

export interface WorkflowGithubState {
  connected: boolean
  login: string | null
  repositories: WorkflowGithubRepository[]
  userCode: string | null
  verificationUri: string | null
  expiresAt: number | null
  error: string | null
}

interface DeviceCode {
  deviceCode: string
  userCode: string
  verificationUri: string
  expiresAt: number
  intervalMs: number
}

export interface WorkflowGithubOptions {
  readToken(): string | null
  writeToken(token: string): void
  clearToken(): void
  openExternal(url: string): void
  fetchImpl?: typeof fetch
}

export class WorkflowGithubConnector {
  private token: string | null
  private login: string | null = null
  private repositories: WorkflowGithubRepository[] = []
  private device: DeviceCode | null = null
  private error: string | null = null
  private controller: AbortController | null = null
  private readonly fetchImpl: typeof fetch
  private lastRefreshAt = 0

  constructor(private readonly options: WorkflowGithubOptions) {
    this.token = options.readToken()
    this.fetchImpl = options.fetchImpl ?? fetch
  }

  async state(): Promise<WorkflowGithubState> {
    if (this.token && Date.now() - this.lastRefreshAt >= 30_000) {
      this.lastRefreshAt = Date.now()
      try {
        const [user, repositories] = await Promise.all([
          this.request<Record<string, unknown>>('/user'),
          this.request<unknown[]>('/user/repos?sort=updated&per_page=100'),
        ])
        this.login = typeof user.login === 'string' ? user.login : null
        this.repositories = Array.isArray(repositories)
          ? repositories.flatMap((item) => {
              if (typeof item !== 'object' || item === null) return []
              const repository = item as Record<string, unknown>
              return typeof repository.full_name === 'string'
                ? [{ fullName: repository.full_name, private: repository.private === true }]
                : []
            })
          : []
      } catch (error) {
        this.error = error instanceof Error ? error.message : String(error)
      }
    }
    return {
      connected: Boolean(this.token),
      login: this.login,
      repositories: this.repositories,
      userCode: this.device?.userCode ?? null,
      verificationUri: this.device?.verificationUri ?? null,
      expiresAt: this.device?.expiresAt ?? null,
      error: this.error,
    }
  }

  async start(): Promise<WorkflowGithubState> {
    this.controller?.abort()
    const controller = new AbortController()
    this.controller = controller
    this.error = null
    this.device = null
    const response = await this.fetchImpl(DEVICE_CODE_URL, {
      method: 'POST',
      headers: { Accept: 'application/json', 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ client_id: CLIENT_ID, scope: 'repo' }),
      signal: controller.signal,
    })
    const answer = await response.json() as Record<string, unknown>
    if (!response.ok || typeof answer.device_code !== 'string' || typeof answer.user_code !== 'string' || typeof answer.verification_uri !== 'string') {
      throw new Error(String(answer.error_description ?? 'GitHub did not start device authorization'))
    }
    this.device = {
      deviceCode: answer.device_code,
      userCode: answer.user_code,
      verificationUri: answer.verification_uri,
      expiresAt: Date.now() + Number(answer.expires_in ?? 900) * 1000,
      intervalMs: Math.max(1, Number(answer.interval ?? 5)) * 1000,
    }
    this.options.openExternal(this.device.verificationUri)
    void this.pollDeviceCode(controller, this.device)
    return this.state()
  }

  async disconnect(): Promise<WorkflowGithubState> {
    this.controller?.abort()
    this.controller = null
    this.device = null
    this.token = null
    this.lastRefreshAt = 0
    this.login = null
    this.repositories = []
    this.error = null
    this.options.clearToken()
    return this.state()
  }

  async latestEvent(repository: string, selectedEvent?: string): Promise<string> {
    const events = await this.request<unknown[]>(`/repos/${repositoryPath(repository)}/events?per_page=100`)
    if (!Array.isArray(events) || !events.length) throw new Error('No recent GitHub event was found')
    const event = events.find((item) => isGithubEvent(item, selectedEvent))
    if (!event) throw new Error(`No recent ${selectedEvent ?? 'GitHub'} event was found`)
    const source = event as Record<string, unknown>
    const payload = asRecord(source.payload)
    const issue = asRecord(payload.issue)
    const pullRequest = asRecord(payload.pull_request)
    const item = Object.keys(issue).length ? issue : pullRequest
    const body = typeof item.body === 'string' ? item.body.slice(0, 2500) : ''
    return JSON.stringify({
      event: String(source.type ?? ''),
      action: String(payload.action ?? ''),
      repository,
      createdAt: String(source.created_at ?? ''),
      actor: asRecord(source.actor).login ?? null,
      item: {
        number: item.number ?? null,
        title: item.title ?? '',
        body,
        url: item.html_url ?? '',
        merged: asRecord(pullRequest).merged === true,
      },
    })
  }

  async sendOutput(input: {
    repository: string
    action: string
    issueNumber: number | null
    title?: string
    labels?: string[]
    body: string
  }): Promise<string> {
    const repository = repositoryPath(input.repository)
    const issueNumber = input.issueNumber
    if (input.action === 'issue.create') {
      const issue = await this.request<Record<string, unknown>>(`/repos/${repository}/issues`, {
        method: 'POST',
        body: JSON.stringify({ title: input.title || 'Workflow result', body: input.body }),
      })
      return `Created issue #${String(issue.number ?? '')}`
    }
    if (issueNumber === null) throw new Error('The GitHub event does not include an issue or pull request number')
    if (input.action === 'comment') {
      await this.request(`/repos/${repository}/issues/${issueNumber}/comments`, {
        method: 'POST',
        body: JSON.stringify({ body: input.body }),
      })
      return `Commented on #${issueNumber}`
    }
    if (input.action === 'label.add') {
      const labels = input.labels ?? []
      if (!labels.length) throw new Error('Choose at least one label')
      await this.request(`/repos/${repository}/issues/${issueNumber}/labels`, {
        method: 'POST',
        body: JSON.stringify({ labels }),
      })
      return `Added labels to #${issueNumber}`
    }
    if (input.action === 'label.remove') {
      for (const label of input.labels ?? []) {
        await this.request(`/repos/${repository}/issues/${issueNumber}/labels/${encodeURIComponent(label)}`, { method: 'DELETE' })
      }
      return `Removed labels from #${issueNumber}`
    }
    if (input.action === 'close' || input.action === 'reopen') {
      await this.request(`/repos/${repository}/issues/${issueNumber}`, {
        method: 'PATCH',
        body: JSON.stringify({ state: input.action === 'close' ? 'closed' : 'open' }),
      })
      return `${input.action === 'close' ? 'Closed' : 'Reopened'} #${issueNumber}`
    }
    throw new Error(`GitHub output action is not supported: ${input.action}`)
  }

  private async pollDeviceCode(controller: AbortController, device: DeviceCode): Promise<void> {
    let interval = device.intervalMs
    try {
      while (!controller.signal.aborted && Date.now() < device.expiresAt) {
        await delay(interval, undefined, { signal: controller.signal })
        const response = await this.fetchImpl(ACCESS_TOKEN_URL, {
          method: 'POST',
          headers: { Accept: 'application/json', 'Content-Type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({ client_id: CLIENT_ID, device_code: device.deviceCode, grant_type: DEVICE_GRANT }),
          signal: controller.signal,
        })
        const answer = await response.json() as Record<string, unknown>
        if (typeof answer.access_token === 'string') {
          this.token = answer.access_token
          this.lastRefreshAt = 0
          this.options.writeToken(this.token)
          this.device = null
          this.error = null
          await this.state()
          return
        }
        if (answer.error === 'authorization_pending') continue
        if (answer.error === 'slow_down') {
          interval += 5000
          continue
        }
        if (answer.error) throw new Error(String(answer.error_description ?? answer.error))
      }
      if (!controller.signal.aborted) throw new Error('GitHub device code expired')
    } catch (error) {
      if (controller.signal.aborted) return
      this.error = error instanceof Error ? error.message : String(error)
      this.device = null
    }
  }

  private async request<T = unknown>(path: string, init: RequestInit = {}): Promise<T> {
    if (!this.token) throw new Error('Connect a GitHub account first')
    const response = await this.fetchImpl(`${API_URL}${path}`, {
      ...init,
      headers: {
        Accept: 'application/vnd.github+json',
        Authorization: `Bearer ${this.token}`,
        'X-GitHub-Api-Version': '2022-11-28',
        ...(init.body ? { 'Content-Type': 'application/json' } : {}),
        ...init.headers,
      },
    })
    const body = response.status === 204 ? null : await response.json() as Record<string, unknown>
    if (!response.ok) throw new Error(typeof body?.message === 'string' ? body.message : `GitHub returned HTTP ${response.status}`)
    return body as T
  }
}

function repositoryPath(repository: string): string {
  return repository.split('/').map((part) => encodeURIComponent(part)).join('/')
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {}
}

function isGithubEvent(value: unknown, selectedEvent?: string): boolean {
  if (!selectedEvent) return true
  const event = asRecord(value)
  const payload = asRecord(event.payload)
  const action = payload.action
  switch (selectedEvent) {
    case 'issue.opened': return event.type === 'IssuesEvent' && action === 'opened'
    case 'issue.closed': return event.type === 'IssuesEvent' && action === 'closed'
    case 'pr.opened': return event.type === 'PullRequestEvent' && action === 'opened'
    case 'pr.merged': return event.type === 'PullRequestEvent' && action === 'closed' && asRecord(payload.pull_request).merged === true
    case 'comment': return event.type === 'IssueCommentEvent'
    default: return false
  }
}
