import type { WorkflowGraph, WorkflowGraphNode } from '@/shared/channels/team'

export type WorkflowTemplateId = 'morningBrief' | 'answerIssues' | 'weeklyReport' | 'priceWatch' | 'socialPost' | 'blank'

export interface WorkflowTemplate {
  id: WorkflowTemplateId
  titleKey: string
  descriptionKey: string
  graph: (teammateId: string) => WorkflowGraph
  schedule?: { cron: string }
}

function node(
  id: string,
  kind: WorkflowGraphNode['kind'],
  x: number,
  y: number,
  fields: WorkflowGraphNode['fields'],
  schedule?: WorkflowGraphNode['schedule'],
): WorkflowGraphNode {
  return { id, kind, at: { x, y }, fields, ...(schedule ? { schedule } : {}) }
}

function edge(id: string, from: string, to: string, branch?: 'yes' | 'no'): WorkflowGraph['edges'][number] {
  return { id, from, to, type: 'text', ...(branch ? { branch } : {}) }
}

export const WORKFLOW_TEMPLATES: readonly WorkflowTemplate[] = [
  {
    id: 'morningBrief',
    titleKey: 'workflowTemplateMorningBrief',
    descriptionKey: 'workflowTemplateMorningBriefDescription',
    schedule: { cron: '0 8 * * *' },
    graph: (teammateId) => ({
      nodes: [
        node('start', 'trigger', 0, 40, { trigger: 'schedule' }, { kind: 'daily', time: '08:00' }),
        node('collect', 'agent', 440, 0, { agentId: teammateId, task: 'Get five concise updates about topics I follow. Include a source for each item.' }),
        node('send', 'output', 920, 40, { target: 'notify', title: 'Morning brief', message: 'Send the collected updates.' }),
      ],
      edges: [edge('start-collect', 'start', 'collect'), edge('collect-send', 'collect', 'send')],
      strokes: [],
    }),
  },
  {
    id: 'answerIssues',
    titleKey: 'workflowTemplateAnswerIssues',
    descriptionKey: 'workflowTemplateAnswerIssuesDescription',
    graph: (teammateId) => ({
      nodes: [
        node('issue', 'trigger', 0, 60, { trigger: 'github', event: 'issue.opened', filters: 'notBot' }),
        node('triage', 'agent', 440, 0, { agentId: teammateId, task: 'Read the new issue, identify a likely cause, draft a concise friendly reply, and choose one label.' }),
        node('reply', 'output', 920, -160, { target: 'github', action: 'comment', item: 'event', repository: 'trigger' }),
        node('label', 'output', 920, 240, { target: 'github', action: 'label.add', item: 'event', repository: 'trigger', labelsFrom: 'agent', labels: 'bug\nquestion\nenhancement' }),
      ],
      edges: [edge('issue-triage', 'issue', 'triage'), edge('triage-reply', 'triage', 'reply'), edge('triage-label', 'triage', 'label')],
      strokes: [],
    }),
  },
  {
    id: 'weeklyReport',
    titleKey: 'workflowTemplateWeeklyReport',
    descriptionKey: 'workflowTemplateWeeklyReportDescription',
    schedule: { cron: '0 16 * * 5' },
    graph: (teammateId) => ({
      nodes: [
        node('friday', 'trigger', 0, 40, { trigger: 'schedule' }, { kind: 'weekly', weekday: 5, time: '16:00' }),
        node('sum', 'agent', 440, 0, { agentId: teammateId, task: 'Summarize the team’s completed work, unresolved issues, and next steps for this week.' }),
        node('check', 'approval', 920, 40, { question: 'Approve this weekly report before sending it?' }),
        node('post', 'output', 1360, 40, { target: 'notify', title: 'Weekly report', message: 'Send the approved weekly report.' }),
      ],
      edges: [edge('friday-sum', 'friday', 'sum'), edge('sum-check', 'sum', 'check'), edge('check-post', 'check', 'post')],
      strokes: [],
    }),
  },
  {
    id: 'priceWatch',
    titleKey: 'workflowTemplatePriceWatch',
    descriptionKey: 'workflowTemplatePriceWatchDescription',
    schedule: { cron: '0 9 * * *' },
    graph: (teammateId) => ({
      nodes: [
        node('morning', 'trigger', 0, 40, { trigger: 'schedule' }, { kind: 'daily', time: '09:00' }),
        node('read', 'agent', 440, 0, { agentId: teammateId, task: 'Open the configured product page and report its current price and URL. Product page: https://example.com/product' }),
        node('lower', 'condition', 920, 40, { rule: 'The price is less than 100.' }),
        node('alert', 'output', 1360, 40, { target: 'notify', title: 'Price drop', message: 'Notify me when the price is below the limit.' }),
      ],
      edges: [edge('morning-read', 'morning', 'read'), edge('read-lower', 'read', 'lower'), edge('lower-alert', 'lower', 'alert', 'yes')],
      strokes: [],
    }),
  },
  {
    id: 'socialPost',
    titleKey: 'workflowTemplateSocialPost',
    descriptionKey: 'workflowTemplateSocialPostDescription',
    graph: () => ({
      nodes: [
        node('idea', 'prompt', 0, 160, { text: 'We now open on Sundays, from 10:00 to 16:00.' }),
        node('write', 'llm', 440, 0, { prompt: 'Write a concise social post based on this idea.' }),
        node('picture', 'image', 440, 380, { media: 'image', prompt: 'Create a clean, bright square picture for the post.', aspect: '1:1' }),
      ],
      edges: [edge('idea-write', 'idea', 'write'), edge('idea-picture', 'idea', 'picture')],
      strokes: [],
    }),
  },
]

export function blankWorkflowGraph(): WorkflowGraph {
  return { nodes: [], edges: [], strokes: [] }
}
