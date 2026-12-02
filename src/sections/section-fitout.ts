import { BusinessError, clock, identifier, quantity, requireCondition } from '../domain.js'
import type { ScheduledEvent } from '../planning/agenda.js'
import { roleIs, type Operator } from '../turnover/handoff.js'
import type { FitoutReport } from '../turnover/fitout.js'
import { fitoutTests } from '../turnover/fitout.js'
import { newSectionFitout, type SectionFitout } from './model.js'

function consistent(record: SectionFitout, event: ScheduledEvent, minute: number): void {
  clock(minute)
  requireCondition(record.id === newSectionFitout(event, record.sectionId).id &&
    record.revision === event.revision && event.state === 'scheduled',
    'STALE_FITOUT', 'Section fit-out belongs to another event revision')
  requireCondition(record.lastAction === null || minute >= record.lastAction,
    'OUT_OF_ORDER', 'Section fit-out cannot be backdated')
}

export function startSectionFitout(record: SectionFitout, event: ScheduledEvent, actor: Operator,
  minute: number, deliveryBlocked: boolean): SectionFitout {
  roleIs(actor, 'facilities')
  consistent(record, event, minute)
  requireCondition(record.stage === 'waiting', 'FITOUT_STARTED', 'Section fit-out has already started')
  requireCondition(minute >= event.setup.start && minute < event.publicHours.end,
    'FITOUT_WINDOW', 'Work is outside the event setup and public window')
  if (deliveryBlocked) throw new BusinessError('TURNOVER_PENDING', 'The previous event has not delivered this section')
  return { ...record, stage: 'working', startedAt: minute, lastAction: minute }
}

/**
 * Section-scoped measurement. Power and egress keep the same responsibility
 * and thresholds as the whole-hall flow; layout records the places installed in
 * this partition. The total commitment stays bounded by the whole hall's
 * audienceLimit (enforced at ticket issue and scan), so a section layout is
 * accepted when it reports a positive, within-commitment place count.
 */
function normalizeSectionReport(report: FitoutReport, event: ScheduledEvent, actor: Operator):
  [unknown, boolean] {
  switch (report.type) {
    case 'power': {
      roleIs(actor, 'electrical')
      const measuredWatts = quantity(report.measuredWatts, 'measured watts', 0)
      return [{ type: 'power', measuredWatts, circuit: identifier(report.circuit) },
        measuredWatts <= event.watts]
    }
    case 'layout': {
      roleIs(actor, 'facilities')
      const installedPlaces = quantity(report.installedPlaces, 'installed places', 0)
      const clean = { type: 'layout', installedPlaces, reference: report.reference.trim() }
      return [clean, installedPlaces > 0 && installedPlaces <= event.audienceLimit]
    }
    case 'egress':
      roleIs(actor, 'inspector')
      return [{ type: 'egress', clear: report.clear, inspection: report.inspection.trim() }, report.clear]
  }
}

export function logSectionReport(record: SectionFitout, event: ScheduledEvent, actor: Operator,
  minute: number, report: FitoutReport): SectionFitout {
  consistent(record, event, minute)
  requireCondition(record.stage === 'working', 'FITOUT_NOT_WORKING', 'Section fit-out is not in progress')
  const [clean, passed] = normalizeSectionReport(report, event, actor)
  return {
    ...record, lastAction: minute,
    inspections: [...record.inspections, {
      report: clean, actor: actor.id, minute, result: passed ? 'pass' : 'fail',
    }],
  }
}

export function pendingSectionTests(record: SectionFitout): string[] {
  const active = new Map<string, SectionFitout['inspections'][number]>()
  for (const evidence of record.inspections) {
    const type = (evidence.report as { type?: string }).type
    if (type) active.set(type, evidence)
  }
  return fitoutTests.filter(type => active.get(type)?.result !== 'pass')
}

export function acceptSectionFitout(record: SectionFitout, event: ScheduledEvent,
  actor: Operator, minute: number): SectionFitout {
  roleIs(actor, 'inspector')
  consistent(record, event, minute)
  requireCondition(record.stage === 'working', 'FITOUT_NOT_WORKING', 'Section fit-out is not in progress')
  const missing = pendingSectionTests(record)
  if (missing.length) throw new BusinessError('FITOUT_TESTS_PENDING', 'Unresolved section commissioning tests', { missing })
  return { ...record, stage: 'accepted', acceptedAt: minute, acceptedBy: actor.id, lastAction: minute }
}
