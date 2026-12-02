import { BusinessError, clock, identifier, label, requireCondition, textCompare } from '../domain.js'
import type { Operator } from '../turnover/handoff.js'

/* ------------------------------------------------------------------ */
/* Partition (section) use and per-section clearance / delivery        */
/* ------------------------------------------------------------------ */

export type SectionStage = 'registered' | 'working' | 'cleared' | 'released'

export interface SectionCheck {
  step: string
  actor: string
  minute: number
  receipt: string
  result: 'pass' | 'fail'
  note?: string
}

export interface SectionObstruction {
  id: string
  description: string
  raisedBy: string
  raisedAt: number
  resolvedAt: number | null
  resolvedBy: string | null
}

export interface SectionRecord {
  id: string
  eventId: string
  eventRevision: number
  zoneId: string
  sectionId: string
  name: string
  purpose: string
  start: number
  end: number
  registeredBy: string
  registeredAt: number
  stage: SectionStage
  checks: SectionCheck[]
  obstructions: SectionObstruction[]
  startedAt: number | null
  clearedAt: number | null
  releasedAt: number | null
  releasedBy: string | null
  lastAction: number | null
}

export const standardSectionSteps = ['clear', 'clean', 'isolate', 'inspect'] as const

export interface SectionRegisterInput {
  id: string
  eventId: string
  zoneId: string
  sectionId: string
  name?: string
  purpose: string
  start: number
  end: number
}

export function sectionRecordId(eventId: string, sectionId: string): string {
  return eventId + '__' + sectionId
}

export function registerSection(event: { id: string; revision: number; zoneId: string; state: string },
  input: SectionRegisterInput, actor: Operator, minute: number): SectionRecord {
  clock(minute)
  const id = identifier(input.id, 'section registration id')
  const eventId = identifier(input.eventId, 'event id')
  const sectionId = identifier(input.sectionId, 'section id')
  const zoneId = identifier(input.zoneId, 'zone id')
  requireCondition(event.state === 'scheduled', 'BAD_EVENT', 'Event is not scheduled')
  requireCondition(event.id === eventId && event.zoneId === zoneId, 'SECTION_ZONE_MISMATCH',
    'Section must belong to the event zone')
  requireCondition(Number.isSafeInteger(input.start) && Number.isSafeInteger(input.end) &&
    input.start >= 0 && input.end > input.start, 'BAD_TIME', 'Section interval is invalid')
  // Registration may happen while the interval is already under way (staggered
  // handover), but a fully finished interval cannot be registered.
  requireCondition(minute < input.end, 'SECTION_INTERVAL_PAST', 'Section interval has already ended')
  return {
    id, eventId, eventRevision: event.revision, zoneId, sectionId,
    name: label(input.name ?? sectionId, 'section name'), purpose: label(input.purpose, 'purpose'),
    start: input.start, end: input.end, registeredBy: actor.id, registeredAt: minute,
    stage: 'registered', checks: [], obstructions: [], startedAt: null,
    clearedAt: null, releasedAt: null, releasedBy: null, lastAction: null,
  }
}

/** Deterministic record used when a section-scoped command arrives without a registration. */
export function ensureSectionRecord(event: { id: string; revision: number; zoneId: string; state: string },
  sectionId: string, minute: number, actor: Operator, purpose = 'turnover',
  interval?: { start: number; end: number }): SectionRecord {
  const id = sectionRecordId(event.id, sectionId)
  const start = interval?.start ?? Math.max(0, minute)
  const end = interval?.end ?? start + 1
  return {
    id, eventId: event.id, eventRevision: event.revision, zoneId: event.zoneId,
    sectionId: identifier(sectionId, 'section id'), name: sectionId, purpose: label(purpose, 'purpose'),
    start, end, registeredBy: actor.id, registeredAt: minute,
    stage: 'registered', checks: [], obstructions: [], startedAt: null,
    clearedAt: null, releasedAt: null, releasedBy: null, lastAction: null,
  }
}

function chrono(record: { lastAction: number | null }, minute: number): void {
  clock(minute)
  requireCondition(record.lastAction === null || minute >= record.lastAction,
    'OUT_OF_ORDER', 'A section action cannot precede a logged action')
}

function verifySectionVersion(record: SectionRecord, event: { id: string; revision: number; state: string }): void {
  requireCondition(event.state === 'scheduled' && record.eventId === event.id &&
    record.eventRevision === event.revision, 'STALE_SECTION', 'Section belongs to another schedule revision')
}

export function startSection(record: SectionRecord, event: { id: string; revision: number; state: string },
  _actor: Operator, minute: number): SectionRecord {
  verifySectionVersion(record, event)
  chrono(record, minute)
  requireCondition(record.stage === 'registered', 'SECTION_STARTED', 'Section work has already started')
  return { ...record, stage: 'working', startedAt: minute, lastAction: minute }
}

export function signSection(record: SectionRecord, event: { id: string; revision: number; state: string },
  actor: Operator, minute: number, step: string, receipt: string, result: 'pass' | 'fail' = 'pass',
  note?: string): SectionRecord {
  verifySectionVersion(record, event)
  chrono(record, minute)
  requireCondition(record.stage !== 'released', 'SECTION_RELEASED', 'Released section cannot be signed again')
  requireCondition(record.stage === 'working' || record.stage === 'registered' || record.stage === 'cleared',
    'SECTION_NOT_WORKING', 'Section clearance is not in progress')
  const cleanStep = identifier(step, 'section step')
  const cleanReceipt = identifier(receipt, 'receipt')
  requireCondition(!record.checks.some(check => check.step === cleanStep && check.receipt === cleanReceipt),
    'RECEIPT_REUSED', 'Evidence receipt is already in use for this section')
  if (cleanStep === 'inspect') {
    requireCondition(!record.obstructions.some(item => item.resolvedAt === null),
      'OPEN_OBSTRUCTION', 'Resolve section obstructions before inspection')
  }
  const checks = [...record.checks, {
    step: cleanStep, actor: actor.id, minute, receipt: cleanReceipt, result,
    ...(note ? { note: label(note, 'note') } : {}),
  }]
  const standardComplete = standardSectionSteps.every(stepName =>
    checks.some(check => check.step === stepName && check.result === 'pass'))
  const noOpenObstructions = !record.obstructions.some(o => o.resolvedAt === null)
  const becomesCleared = standardComplete && noOpenObstructions && checks.every(check => check.result === 'pass')
  return {
    ...record, checks,
    stage: becomesCleared ? 'cleared' : 'working',
    startedAt: record.startedAt ?? minute,
    clearedAt: becomesCleared ? (record.clearedAt ?? minute) : record.clearedAt,
    lastAction: minute,
  }
}

/** One-shot registration of a section clearance result (the "清场结果"). */
export function recordSectionClearance(record: SectionRecord,
  event: { id: string; revision: number; state: string }, actor: Operator, minute: number,
  receipt: string, passed: boolean, note?: string): SectionRecord {
  verifySectionVersion(record, event)
  chrono(record, minute)
  requireCondition(record.stage !== 'released', 'SECTION_RELEASED', 'Released section cannot be signed again')
  const updated: SectionRecord = {
    ...record,
    stage: record.stage === 'registered' ? 'working' : record.stage,
    startedAt: record.startedAt ?? minute,
    checks: [...record.checks, {
      step: 'clearance', actor: actor.id, minute, receipt: identifier(receipt, 'receipt'),
      result: passed ? 'pass' : 'fail', ...(note ? { note: label(note, 'note') } : {}),
    }],
    lastAction: minute,
  }
  if (passed && !updated.obstructions.some(o => o.resolvedAt === null)) {
    return { ...updated, stage: 'cleared', clearedAt: minute }
  }
  return updated
}

export function raiseSectionObstruction(record: SectionRecord,
  event: { id: string; revision: number; state: string }, actor: Operator, minute: number,
  id: string, description: string): SectionRecord {
  verifySectionVersion(record, event)
  chrono(record, minute)
  requireCondition(record.stage !== 'released', 'SECTION_RELEASED', 'Released section cannot receive obstacles')
  requireCondition(!record.obstructions.some(item => item.id === id), 'OBSTRUCTION_EXISTS', 'Obstruction already logged')
  return {
    ...record,
    checks: record.checks.filter(check => check.step !== 'inspect' && check.step !== 'clearance'),
    stage: 'working', clearedAt: null, lastAction: minute,
    obstructions: [...record.obstructions, {
      id: identifier(id), description: label(description), raisedBy: actor.id, raisedAt: minute,
      resolvedAt: null, resolvedBy: null,
    }],
  }
}

export function resolveSectionObstruction(record: SectionRecord,
  event: { id: string; revision: number; state: string }, actor: Operator, minute: number,
  id: string): SectionRecord {
  verifySectionVersion(record, event)
  chrono(record, minute)
  const obstruction = record.obstructions.find(item => item.id === id)
  requireCondition(obstruction, 'UNKNOWN_OBSTRUCTION', 'Section obstruction is absent')
  requireCondition(obstruction.resolvedAt === null, 'OBSTRUCTION_RESOLVED', 'Obstruction already resolved')
  return {
    ...record, lastAction: minute,
    obstructions: record.obstructions.map(item => item.id === id
      ? { ...item, resolvedAt: minute, resolvedBy: actor.id } : item),
  }
}

export interface SectionOccupants {
  trucksStillInside: string[]
  attendance: number
}

export function releaseSection(record: SectionRecord,
  event: { id: string; revision: number; state: string }, actor: Operator, minute: number,
  occupants: SectionOccupants): SectionRecord {
  verifySectionVersion(record, event)
  chrono(record, minute)
  requireCondition(record.stage !== 'released', 'SECTION_ALREADY_RELEASED', 'Section is already delivered')
  if (occupants.trucksStillInside.length || occupants.attendance > 0) {
    throw new BusinessError('OCCUPANTS_REMAIN', 'The section still contains tracked occupants', {
      sectionId: record.sectionId, ...occupants,
    })
  }
  requireCondition(!record.obstructions.some(item => item.resolvedAt === null),
    'OPEN_OBSTRUCTION', 'Resolve section obstructions before delivery')
  const hasEvidence = record.clearedAt !== null || record.checks.some(check => check.result === 'pass')
  requireCondition(hasEvidence, 'SECTION_CHECKS_MISSING', 'Register the section clearance result before delivery')
  return { ...record, stage: 'released', releasedAt: minute, releasedBy: actor.id, lastAction: minute }
}

/** Whether the predecessor event has delivered this exact section by `minute`. */
export function sectionDeliveryBlock(records: Iterable<SectionRecord>, predecessorEventId: string,
  sectionId: string, minute: number): string | null {
  const record = [...records].find(item => item.eventId === predecessorEventId && item.sectionId === sectionId)
  if (!record) return null // predecessor is managed by the whole-hall handoff flow
  if (record.stage !== 'released' || record.releasedAt === null || record.releasedAt > minute) {
    return predecessorEventId
  }
  return null
}

export function sectionReleaseBlockers(record: SectionRecord | undefined, occupants: SectionOccupants,
  minute: number): string[] {
  if (!record) return ['SECTION_NOT_REGISTERED']
  if (record.stage === 'released') return []
  const blockers: string[] = []
  if (record.obstructions.some(o => o.resolvedAt === null)) blockers.push('OPEN_OBSTRUCTION')
  if (!record.clearedAt && !record.checks.some(c => c.result === 'pass')) blockers.push('CLEARANCE_RESULT_MISSING')
  if (occupants.trucksStillInside.length) blockers.push('TRUCK_INSIDE')
  if (occupants.attendance > 0) blockers.push('VISITORS_REMAIN')
  if (record.lastAction !== null && record.lastAction > minute) blockers.push('OUT_OF_ORDER')
  return blockers
}

/* ------------------------------------------------------------------ */
/* Shared corridor (共用通道) inspection, obstacles and release       */
/* ------------------------------------------------------------------ */

export type CorridorStage = 'registered' | 'inspected' | 'open' | 'blocked' | 'closed'

export interface CorridorCheck {
  actor: string
  minute: number
  receipt: string
  result: 'pass' | 'fail'
  note?: string
}

export interface CorridorObstruction {
  id: string
  description: string
  raisedBy: string
  raisedAt: number
  resolvedAt: number | null
  resolvedBy: string | null
}

export interface CorridorRecord {
  id: string
  name: string
  zoneId: string | null
  sectionIds: string[]
  registeredBy: string
  registeredAt: number
  stage: CorridorStage
  checks: CorridorCheck[]
  obstructions: CorridorObstruction[]
  openedAt: number | null
  openedBy: string | null
  lastAction: number | null
}

export interface CorridorRegisterInput {
  id: string
  name?: string
  sectionIds: string[]
  zoneId?: string
}

export function registerCorridor(input: CorridorRegisterInput, actor: Operator, minute: number,
  existing?: CorridorRecord): CorridorRecord {
  clock(minute)
  const id = identifier(input.id, 'corridor id')
  const sectionIds = [...new Set(input.sectionIds.map(item => identifier(item, 'section id')))].sort(textCompare)
  requireCondition(sectionIds.length >= 2, 'BAD_CORRIDOR', 'A shared corridor must serve at least two sections')
  const zoneId = input.zoneId ? identifier(input.zoneId, 'zone id') : null
  if (existing) {
    return {
      ...existing,
      name: input.name ? label(input.name, 'corridor name') : existing.name,
      sectionIds: sectionIds.length ? sectionIds : existing.sectionIds,
      zoneId: zoneId ?? existing.zoneId,
      lastAction: minute,
    }
  }
  return {
    id, name: label(input.name ?? id, 'corridor name'), zoneId, sectionIds,
    registeredBy: actor.id, registeredAt: minute, stage: 'registered',
    checks: [], obstructions: [], openedAt: null, openedBy: null, lastAction: null,
  }
}

function chronoCorridor(record: CorridorRecord, minute: number): void {
  clock(minute)
  requireCondition(record.lastAction === null || minute >= record.lastAction,
    'OUT_OF_ORDER', 'Corridor action cannot precede a logged action')
}

export function inspectCorridor(record: CorridorRecord, actor: Operator, minute: number,
  receipt: string, passed: boolean, note?: string): CorridorRecord {
  chronoCorridor(record, minute)
  requireCondition(record.stage !== 'closed', 'CORRIDOR_CLOSED', 'Corridor is closed')
  const cleanReceipt = identifier(receipt, 'receipt')
  requireCondition(!record.checks.some(check => check.receipt === cleanReceipt),
    'RECEIPT_REUSED', 'Corridor evidence receipt is already in use')
  if (passed) {
    requireCondition(!record.obstructions.some(item => item.resolvedAt === null),
      'OPEN_OBSTRUCTION', 'Resolve corridor obstructions before passing inspection')
  }
  const check: CorridorCheck = {
    actor: actor.id, minute, receipt: cleanReceipt, result: passed ? 'pass' : 'fail',
    ...(note ? { note: label(note, 'note') } : {}),
  }
  return {
    ...record, checks: [...record.checks, check],
    // A fresh pass keeps an already released corridor open; otherwise it moves
    // the corridor to the inspected-but-not-released state.
    stage: passed ? (record.stage === 'open' ? 'open' : 'inspected')
      : record.stage === 'open' ? 'blocked' : record.stage,
    lastAction: minute,
  }
}

export function blockCorridor(record: CorridorRecord, actor: Operator, minute: number,
  id: string, description: string): CorridorRecord {
  chronoCorridor(record, minute)
  requireCondition(record.stage !== 'closed', 'CORRIDOR_CLOSED', 'Corridor is closed')
  requireCondition(!record.obstructions.some(item => item.id === id), 'OBSTRUCTION_EXISTS', 'Obstruction already logged')
  return {
    ...record,
    // A newly registered obstacle invalidates the previous clear inspection;
    // the corridor has to be checked again before it can be reopened.
    checks: [],
    stage: 'blocked', openedAt: null, openedBy: null, lastAction: minute,
    obstructions: [...record.obstructions, {
      id: identifier(id), description: label(description), raisedBy: actor.id, raisedAt: minute,
      resolvedAt: null, resolvedBy: null,
    }],
  }
}

export function resolveCorridorObstruction(record: CorridorRecord, actor: Operator, minute: number,
  id: string): CorridorRecord {
  chronoCorridor(record, minute)
  const obstruction = record.obstructions.find(item => item.id === id)
  requireCondition(obstruction, 'UNKNOWN_OBSTRUCTION', 'Corridor obstruction is absent')
  requireCondition(obstruction.resolvedAt === null, 'OBSTRUCTION_RESOLVED', 'Obstruction already resolved')
  return {
    ...record, lastAction: minute,
    obstructions: record.obstructions.map(item => item.id === id
      ? { ...item, resolvedAt: minute, resolvedBy: actor.id } : item),
  }
}

export function openCorridor(record: CorridorRecord, actor: Operator, minute: number): CorridorRecord {
  chronoCorridor(record, minute)
  requireCondition(record.stage !== 'closed', 'CORRIDOR_CLOSED', 'Corridor is closed')
  requireCondition(!record.obstructions.some(item => item.resolvedAt === null),
    'OPEN_OBSTRUCTION', 'Resolve newly registered corridor obstacles before reopening')
  const latestPass = [...record.checks].reverse().find(check => check.result === 'pass')
  requireCondition(latestPass !== undefined, 'CORRIDOR_NOT_INSPECTED', 'Corridor must pass inspection before release')
  requireCondition(latestPass.minute <= minute, 'OUT_OF_ORDER', 'Inspection is dated after the release')
  return { ...record, stage: 'open', openedAt: minute, openedBy: actor.id, lastAction: minute }
}

export function closeCorridor(record: CorridorRecord, _actor: Operator, minute: number): CorridorRecord {
  chronoCorridor(record, minute)
  requireCondition(record.stage === 'open' || record.stage === 'inspected',
    'CORRIDOR_NOT_OPEN', 'Corridor is not open')
  return { ...record, stage: 'closed', openedAt: null, openedBy: null, lastAction: minute }
}

/* ------------------------------------------------------------------ */
/* Time-sliced passage / door credentials                              */
/* ------------------------------------------------------------------ */

export type GrantKind = 'passage' | 'door'
export type GrantSubject = 'booking' | 'vehicle' | 'section' | 'corridor'

export interface AccessGrant {
  id: string
  kind: GrantKind
  eventId: string | null
  zoneId: string | null
  sectionId: string
  corridorId: string | null
  subjectType: GrantSubject
  subjectId: string
  start: number
  end: number
  issuedBy: string
  issuedAt: number
  revokedAt: number | null
  revokedBy: string | null
  note: string | null
}

export interface GrantInput {
  id: string
  kind?: string
  type?: string
  eventId?: string
  zoneId?: string
  sectionId: string
  corridorId?: string
  subjectType?: string
  subject?: string
  target?: string
  bookingId?: string
  vehicle?: string
  start: number
  end: number
  reason?: string
}

export function issueGrant(input: GrantInput, actor: Operator, minute: number): AccessGrant {
  clock(minute)
  const kindRaw = (input.kind ?? input.type ?? 'passage').toLowerCase()
  const kind: GrantKind = kindRaw === 'door' || kindRaw === 'door-access' || kindRaw === 'open'
    ? 'door' : 'passage'
  const sectionId = identifier(input.sectionId, 'section id')
  const start = input.start
  const end = input.end
  requireCondition(Number.isSafeInteger(start) && Number.isSafeInteger(end) && start >= 0 && end > start,
    'BAD_TIME', 'Grant window is invalid')
  requireCondition(minute <= start, 'GRANT_IN_PAST', 'Cannot issue a credential for a window that has started')
  let subjectType: GrantSubject
  let subjectId: string
  if (input.bookingId) {
    subjectType = 'booking'
    subjectId = identifier(input.bookingId, 'booking id')
  } else if (input.vehicle) {
    subjectType = 'vehicle'
    subjectId = input.vehicle.trim().toUpperCase()
  } else if (input.subjectType) {
    subjectType = input.subjectType as GrantSubject
    subjectId = identifier(input.subject ?? input.target ?? input.sectionId, 'grant subject')
  } else if (input.subject ?? input.target) {
    const raw = (input.subject ?? input.target) as string
    subjectType = kind === 'door' ? 'section' : 'booking'
    subjectId = identifier(raw, 'grant subject')
  } else {
    subjectType = kind === 'door' ? 'section' : 'section'
    subjectId = sectionId
  }
  const corridorId = input.corridorId ? identifier(input.corridorId, 'corridor id') : null
  return {
    id: identifier(input.id, 'grant id'), kind,
    eventId: input.eventId ? identifier(input.eventId, 'event id') : null,
    zoneId: input.zoneId ? identifier(input.zoneId, 'zone id') : null,
    sectionId, corridorId, subjectType, subjectId, start, end,
    issuedBy: actor.id, issuedAt: minute, revokedAt: null, revokedBy: null,
    note: input.reason ? label(input.reason, 'grant reason') : null,
  }
}

export function revokeGrant(grant: AccessGrant, actor: Operator, minute: number): AccessGrant {
  clock(minute)
  requireCondition(grant.revokedAt === null, 'GRANT_REVOKED', 'Credential already revoked')
  requireCondition(minute >= grant.issuedAt, 'OUT_OF_ORDER', 'Revocation precedes issuance')
  return { ...grant, revokedAt: minute, revokedBy: actor.id }
}

export function grantStatus(grant: AccessGrant, minute: number): 'revoked' | 'upcoming' | 'active' | 'expired' {
  if (grant.revokedAt !== null) return 'revoked'
  if (minute < grant.start) return 'upcoming'
  if (minute >= grant.end) return 'expired'
  return 'active'
}

/** Find a currently valid credential matching a section-bound vehicle booking. */
export function matchingPassGrant(grants: Iterable<AccessGrant>, booking: {
  id: string; vehicle: string; sectionId?: string | null; corridorId?: string | null
}, minute: number): AccessGrant | null {
  const matches = [...grants].filter(grant => {
    if (grant.kind !== 'passage' || grant.revokedAt !== null) return false
    if (grant.sectionId !== (booking.sectionId ?? grant.sectionId)) return false
    if (grant.corridorId && booking.corridorId && grant.corridorId !== booking.corridorId) return false
    if (grant.subjectType === 'booking') return grant.subjectId === booking.id
    if (grant.subjectType === 'vehicle') return grant.subjectId === booking.vehicle.toUpperCase()
    if (grant.subjectType === 'section') return grant.subjectId === booking.sectionId
    return false
  }).sort((a, b) => a.start - b.start || textCompare(a.id, b.id))
  return matches.find(grant => grant.start <= minute && minute < grant.end) ?? matches[0] ?? null
}

/* ------------------------------------------------------------------ */
/* Per-section commissioning (现场测量) and admission gate             */
/* ------------------------------------------------------------------ */

export interface SectionInspection {
  report: unknown
  actor: string
  minute: number
  result: 'pass' | 'fail'
}

export interface SectionFitout {
  id: string
  eventId: string
  sectionId: string
  revision: number
  stage: 'waiting' | 'working' | 'accepted'
  startedAt: number | null
  acceptedAt: number | null
  acceptedBy: string | null
  lastAction: number | null
  inspections: SectionInspection[]
}

export function newSectionFitout(event: { id: string; revision: number; state: string },
  sectionId: string): SectionFitout {
  return {
    id: sectionRecordId(event.id, sectionId), eventId: event.id, sectionId,
    revision: event.revision, stage: 'waiting', startedAt: null, acceptedAt: null,
    acceptedBy: null, lastAction: null, inspections: [],
  }
}

export interface SectionHold {
  id: string
  reason: string
  createdBy: string
  openedAt: number
  closedBy: string | null
  closedAt: number | null
}

export interface SectionGate {
  id: string
  eventId: string
  sectionId: string
  revision: number
  stage: 'locked' | 'open' | 'closed'
  openedAt: number | null
  closedAt: number | null
  holds: SectionHold[]
  channelReceipt: string | null
  channelActor: string | null
  channelAt: number | null
  lastAction: number | null
}

export function newSectionGate(event: { id: string; revision: number }, sectionId: string): SectionGate {
  return {
    id: sectionRecordId(event.id, sectionId), eventId: event.id, sectionId,
    revision: event.revision, stage: 'locked', openedAt: null, closedAt: null, holds: [],
    channelReceipt: null, channelActor: null, channelAt: null, lastAction: null,
  }
}

export function activeSectionHolds(gate: SectionGate, minute: number): SectionHold[] {
  clock(minute)
  return gate.holds.filter(item => item.openedAt <= minute && (item.closedAt === null || minute < item.closedAt))
    .sort((a, b) => textCompare(a.id, b.id))
}
