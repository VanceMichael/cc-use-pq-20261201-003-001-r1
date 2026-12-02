import { at, BusinessError, clock, identifier, label, requireCondition } from '../domain.js'
import type { ScheduledEvent } from '../planning/agenda.js'
import { roleIs, type Operator } from '../turnover/handoff.js'
import { activeSectionHolds, type SectionGate } from './model.js'

function clockGate(gate: SectionGate, event: ScheduledEvent, minute: number): void {
  clock(minute)
  requireCondition(gate.eventId === event.id && gate.revision === event.revision && event.state === 'scheduled',
    'STALE_GATE', 'Section gate belongs to a different event revision')
  requireCondition(gate.lastAction === null || minute >= gate.lastAction,
    'OUT_OF_ORDER', 'Gate action predates the previous action')
}

export function sectionHold(gate: SectionGate, event: ScheduledEvent, actor: Operator,
  id: string, reason: string, minute: number): SectionGate {
  roleIs(actor, 'facilities', 'gate')
  clockGate(gate, event, minute)
  requireCondition(gate.stage !== 'closed', 'GATE_CLOSED', 'Closed section gate cannot be held')
  requireCondition(!gate.holds.some(item => item.id === id), 'DUPLICATE_HOLD', 'Hold already exists')
  return {
    ...gate, lastAction: minute,
    holds: [...gate.holds, {
      id: identifier(id), reason: label(reason), createdBy: actor.id, openedAt: minute,
      closedBy: null, closedAt: null,
    }],
  }
}

export function sectionLift(gate: SectionGate, event: ScheduledEvent, actor: Operator,
  id: string, minute: number): SectionGate {
  roleIs(actor, 'facilities')
  clockGate(gate, event, minute)
  const item = gate.holds.find(entry => entry.id === id)
  requireCondition(item && item.closedAt === null, 'NO_ACTIVE_HOLD', 'No active hold with that id')
  return {
    ...gate, lastAction: minute,
    holds: gate.holds.map(entry => entry.id === id
      ? { ...entry, closedAt: minute, closedBy: actor.id } : entry),
  }
}

export interface SectionOpenRequirements {
  minute: number
  fitoutAccepted: boolean
  channelConfirmed: boolean
  deliveryBlock: string | null
}

export function openSectionGate(gate: SectionGate, event: ScheduledEvent, actor: Operator,
  requirements: SectionOpenRequirements): SectionGate {
  roleIs(actor, 'gate')
  clockGate(gate, event, requirements.minute)
  requireCondition(gate.stage === 'locked', 'GATE_ALREADY_CHANGED', 'Only a locked section gate can open')
  const reasons: string[] = []
  if (event.state !== 'scheduled' || gate.revision !== event.revision) reasons.push('EVENT_UNAVAILABLE')
  if (!at(event.publicHours, requirements.minute)) reasons.push('OUTSIDE_PUBLIC_HOURS')
  if (requirements.deliveryBlock) reasons.push('TURNOVER_PENDING')
  if (!requirements.fitoutAccepted) reasons.push('FITOUT_PENDING')
  if (!requirements.channelConfirmed) reasons.push('CHANNEL_NOT_CONFIRMED')
  if (activeSectionHolds(gate, requirements.minute).length) reasons.push('SAFETY_HOLD')
  if (reasons.length) throw new BusinessError('OPEN_BLOCKED', 'Section gate cannot open', { sectionId: gate.sectionId, reasons })
  return { ...gate, stage: 'open', openedAt: requirements.minute, lastAction: requirements.minute }
}

export function closeSectionGate(gate: SectionGate, event: ScheduledEvent, actor: Operator,
  minute: number): SectionGate {
  roleIs(actor, 'gate')
  clockGate(gate, event, minute)
  requireCondition(gate.stage === 'open', 'GATE_NOT_OPEN', 'Section gate is not open')
  return { ...gate, stage: 'closed', closedAt: minute, lastAction: minute }
}

export interface SectionGateDecision {
  allowed: boolean
  reasons: string[]
}

export function sectionAdmission(gate: SectionGate, event: ScheduledEvent, deliveryBlock: string | null,
  fitoutAccepted: boolean, channelConfirmed: boolean, minute: number): SectionGateDecision {
  clock(minute)
  const reasons: string[] = []
  if (event.state !== 'scheduled' || gate.revision !== event.revision) reasons.push('EVENT_UNAVAILABLE')
  if (!at(event.publicHours, minute)) reasons.push('OUTSIDE_PUBLIC_HOURS')
  if (deliveryBlock) reasons.push('TURNOVER_PENDING')
  if (!fitoutAccepted) reasons.push('FITOUT_PENDING')
  if (!channelConfirmed) reasons.push('CHANNEL_NOT_CONFIRMED')
  if (activeSectionHolds(gate, minute).length) reasons.push('SAFETY_HOLD')
  if (gate.openedAt === null || minute < gate.openedAt ||
      (gate.closedAt !== null && minute >= gate.closedAt)) reasons.push('GATE_NOT_OPEN')
  return { allowed: reasons.length === 0, reasons }
}

export function sectionGateSummary(gate: SectionGate, minute: number) {
  return {
    id: gate.id, eventId: gate.eventId, sectionId: gate.sectionId, revision: gate.revision,
    stage: gate.stage, openedAt: gate.openedAt, closedAt: gate.closedAt, lastAction: gate.lastAction,
    channel: gate.channelAt === null ? null : {
      at: gate.channelAt, actor: gate.channelActor, receipt: gate.channelReceipt,
    },
    holds: activeSectionHolds(gate, minute).map(hold => ({ id: hold.id, reason: hold.reason, openedAt: hold.openedAt })),
  }
}
