import type { ExecutionRun, ReportView, RunIdentity, Ticket } from './types.ts'

// Legacy reports can have a null run or generation. Neither identifies a current attempt.
export function sameRun(a: Pick<ReportView, 'runId' | 'generation'>, b: RunIdentity) {
  return a.runId === b.runId && a.generation === b.generation
}

export function sameReport(view: Pick<ReportView, 'runId' | 'generation' | 'reportId'>, run: RunIdentity, reportId: string | null) {
  return sameRun(view, run) && view.reportId === reportId
}

export function ownsRun(ticket: Pick<Ticket, 'id' | 'generation'>, run: Pick<ExecutionRun, 'ticketId' | 'generation'>) {
  return ticket.id === run.ticketId && ticket.generation === run.generation
}

export function sameCheckout(a: Ticket, b: Ticket) {
  return a.repo === b.repo && a.cwd === b.cwd && a.branch === b.branch && a.initiatorSession === b.initiatorSession
}
