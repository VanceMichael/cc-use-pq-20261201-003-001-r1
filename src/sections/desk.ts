import { BusinessError, identifier, requireCondition, textCompare } from '../domain.js'
import { type Action, VenueState } from '../service-state.js'
import type { WriteView } from '../storage/ledger.js'
import type { FreightBooking } from '../operations/freight.js'
import type { Ticket } from '../visitors/tickets.js'
import type { ScheduledEvent } from '../planning/agenda.js'
import {
  blockCorridor, closeCorridor, issueGrant, openCorridor, recordSectionClearance,
  registerCorridor, registerSection, resolveCorridorObstruction, resolveSectionObstruction,
  revokeGrant, sectionRecordId, signSection, startSection,
  type AccessGrant, type CorridorRecord, type CorridorRegisterInput, type GrantInput,
  type SectionRecord, type SectionRegisterInput,
  ensureSectionRecord, inspectCorridor, raiseSectionObstruction, releaseSection,
} from './model.js'
import { newSectionGate, type SectionGate } from './model.js'

export interface SectionClearInput {
  eventId: string
  sectionId: string
  receipt: string
  clear?: boolean
  passed?: boolean
  result?: string
  note?: string
}

export class SectionDesk {
  constructor(private readonly service: VenueState) {}

  /* ----------------------------- sections ----------------------------- */

  register(action: Action, input: SectionRegisterInput) {
    return this.service.run(action, 'section-register', input, db => {
      const event = this.service.event(db, input.eventId)
      requireCondition(!db.get<SectionRecord>('sections', identifier(input.id, 'section registration id')),
        'SECTION_EXISTS', 'Section registration id is already used')
      const pair = this.findSection(db, event.id, input.sectionId)
      requireCondition(!pair, 'SECTION_EXISTS', 'This event already has a registration for that section')
      const record = registerSection(event, input, action.actor, action.minute)
      db.set('sections', record.id, record)
      db.emit('section.registered', event.id, {
        recordId: record.id, sectionId: record.sectionId, purpose: record.purpose,
        start: record.start, end: record.end,
      })
      return record
    })
  }

  start(action: Action, eventId: string, sectionId: string) {
    return this.service.run(action, 'section-start', { eventId, sectionId }, db => {
      const event = this.service.event(db, eventId)
      const record = this.ensureSection(db, event, sectionId, action)
      const next = startSection(record, event, action.actor, action.minute)
      db.emit('section.started', event.id, { sectionId, updatedAt: next.lastAction })
      return this.persistSection(db, next)
    })
  }

  sign(action: Action, eventId: string, sectionId: string, step: string, receipt: string,
    result?: string, note?: string) {
    const passed = result === undefined || result === 'pass' || result === 'clear'
    return this.service.run(action, 'section-sign', { eventId, sectionId, step, receipt, result: passed ? 'pass' : 'fail' }, db => {
      const event = this.service.event(db, eventId)
      const record = this.ensureSection(db, event, sectionId, action)
      const next = signSection(record, event, action.actor, action.minute, step, receipt,
        passed ? 'pass' : 'fail', note)
      db.emit('section.signed', event.id, { sectionId, step, receipt, result: next.checks.at(-1)?.result })
      return this.persistSection(db, next)
    })
  }

  clearResult(action: Action, input: SectionClearInput) {
    const passed = input.passed ?? (input.clear ?? true)
    return this.service.run(action, 'section-clear', input, db => {
      const event = this.service.event(db, input.eventId)
      const record = this.ensureSection(db, event, input.sectionId, action)
      const next = recordSectionClearance(record, event, action.actor, action.minute,
        input.receipt, passed, input.note)
      db.emit('section.cleared-result', event.id, {
        sectionId: input.sectionId, receipt: input.receipt, result: passed ? 'pass' : 'fail',
      })
      return this.persistSection(db, next)
    })
  }

  block(action: Action, eventId: string, sectionId: string, obstructionId: string, description: string) {
    return this.service.run(action, 'section-block', { eventId, sectionId, obstructionId, description }, db => {
      const event = this.service.event(db, eventId)
      const record = this.ensureSection(db, event, sectionId, action)
      const next = raiseSectionObstruction(record, event, action.actor, action.minute, obstructionId, description)
      db.emit('section.obstructed', event.id, { sectionId, obstructionId })
      return this.persistSection(db, next)
    })
  }

  resolve(action: Action, eventId: string, sectionId: string, obstructionId: string) {
    return this.service.run(action, 'section-resolve', { eventId, sectionId, obstructionId }, db => {
      const event = this.service.event(db, eventId)
      const record = this.requireSection(db, eventId, sectionId)
      const next = resolveSectionObstruction(record, event, action.actor, action.minute, obstructionId)
      db.emit('section.unobstructed', event.id, { sectionId, obstructionId })
      return this.persistSection(db, next)
    })
  }

  release(action: Action, eventId: string, sectionId: string) {
    return this.service.run(action, 'section-release', { eventId, sectionId }, db => {
      const event = this.service.event(db, eventId)
      const record = this.requireSection(db, eventId, sectionId)
      const trucks = [...db.list<FreightBooking>('freight').values()]
        .filter(item => item.eventId === event.id && item.state === 'inside' && item.sectionId === sectionId)
        .map(item => item.id).sort(textCompare)
      const attendance = [...db.list<Ticket>('tickets').values()]
        .filter(item => item.eventId === event.id && item.state === 'inside' && item.sectionId === sectionId)
        .reduce((sum, item) => sum + item.party, 0)
      const next = releaseSection(record, event, action.actor, action.minute, { trucksStillInside: trucks, attendance })
      this.service.send(db, event, 'section-released', action.minute,
        'Section ' + sectionId + ' delivered to the next activity')
      db.emit('section.released', event.id, { sectionId, releasedAt: next.releasedAt, trucks, attendance })
      return this.persistSection(db, next)
    })
  }

  channelConfirm(action: Action, input: { eventId: string; sectionId: string; receipt: string; corridorId?: string }) {
    return this.service.run(action, 'section-channel-confirm', input, db => {
      const event = this.service.event(db, input.eventId)
      const gate = this.ensureSectionGate(db, event, input.sectionId)
      const receipt = identifier(input.receipt, 'channel receipt')
      const next: SectionGate = {
        ...gate, channelReceipt: receipt, channelActor: action.actor.id,
        channelAt: action.minute, lastAction: action.minute,
      }
      db.set('sectionGates', next.id, next)
      db.emit('section.channel-confirmed', event.id, {
        sectionId: input.sectionId, receipt, corridorId: input.corridorId ?? null,
      })
      return next
    })
  }

  /* ---------------------------- corridors ----------------------------- */

  registerCorridor(action: Action, input: CorridorRegisterInput) {
    return this.service.run(action, 'corridor-register', input, db => {
      const existing = db.get<CorridorRecord>('corridors', identifier(input.id, 'corridor id'))
      requireCondition(!existing, 'CORRIDOR_EXISTS', 'Corridor is already registered')
      const record = registerCorridor(input, action.actor, action.minute)
      db.set('corridors', record.id, record)
      db.emit('corridor.registered', null, { corridorId: record.id, sectionIds: record.sectionIds })
      return record
    })
  }

  inspectCorridor(action: Action, corridorId: string, receipt: string, passed: boolean, note?: string) {
    return this.service.run(action, 'corridor-inspect', { corridorId, receipt, passed }, db => {
      const record = this.ensureCorridor(db, corridorId, action)
      const next = inspectCorridor(record, action.actor, action.minute, receipt, passed, note)
      db.set('corridors', next.id, next)
      db.emit('corridor.inspected', null, { corridorId, receipt, result: next.checks.at(-1)?.result })
      return next
    })
  }

  blockCorridor(action: Action, corridorId: string, obstructionId: string, description: string) {
    return this.service.run(action, 'corridor-block', { corridorId, obstructionId, description }, db => {
      const record = this.ensureCorridor(db, corridorId, action)
      const next = blockCorridor(record, action.actor, action.minute, obstructionId, description)
      db.set('corridors', next.id, next)
      db.emit('corridor.obstructed', null, { corridorId, obstructionId })
      return next
    })
  }

  resolveCorridor(action: Action, corridorId: string, obstructionId: string) {
    return this.service.run(action, 'corridor-resolve', { corridorId, obstructionId }, db => {
      const record = this.requireCorridor(db, corridorId)
      const next = resolveCorridorObstruction(record, action.actor, action.minute, obstructionId)
      db.set('corridors', next.id, next)
      db.emit('corridor.unobstructed', null, { corridorId, obstructionId })
      return next
    })
  }

  openCorridor(action: Action, corridorId: string) {
    return this.service.run(action, 'corridor-open', { corridorId }, db => {
      const record = this.requireCorridor(db, corridorId)
      const next = openCorridor(record, action.actor, action.minute)
      db.set('corridors', next.id, next)
      db.emit('corridor.opened', null, { corridorId, openedAt: next.openedAt })
      return next
    })
  }

  closeCorridor(action: Action, corridorId: string) {
    return this.service.run(action, 'corridor-close', { corridorId }, db => {
      const record = this.requireCorridor(db, corridorId)
      const next = closeCorridor(record, action.actor, action.minute)
      db.set('corridors', next.id, next)
      db.emit('corridor.closed', null, { corridorId })
      return next
    })
  }

  /* ------------------------------ grants ------------------------------ */

  issueGrant(action: Action, input: GrantInput) {
    return this.service.run(action, 'access-grant', input, db => {
      requireCondition(!db.get<AccessGrant>('grants', identifier(input.id, 'grant id')),
        'GRANT_EXISTS', 'Credential id is already used')
      const grant = issueGrant(input, action.actor, action.minute)
      db.set('grants', grant.id, grant)
      db.emit('grant.issued', grant.eventId, {
        grantId: grant.id, kind: grant.kind, sectionId: grant.sectionId,
        subjectType: grant.subjectType, subjectId: grant.subjectId, start: grant.start, end: grant.end,
      })
      return grant
    })
  }

  revokeGrant(action: Action, id: string) {
    return this.service.run(action, 'access-revoke', { id }, db => {
      const grant = db.get<AccessGrant>('grants', identifier(id, 'grant id'))
      requireCondition(grant, 'UNKNOWN_GRANT', 'Credential does not exist')
      const next = revokeGrant(grant, action.actor, action.minute)
      db.set('grants', next.id, next)
      db.emit('grant.revoked', next.eventId, { grantId: next.id })
      return next
    })
  }

  /* ----------------------------- helpers ------------------------------ */

  findSection(db: WriteView, eventId: string, sectionId: string): SectionRecord | undefined {
    return [...db.list<SectionRecord>('sections').values()]
      .find(record => record.eventId === eventId && record.sectionId === sectionId)
  }

  requireSection(db: WriteView, eventId: string, sectionId: string): SectionRecord {
    const record = this.findSection(db, eventId, sectionId)
    if (!record) {
      throw new BusinessError('SECTION_NOT_REGISTERED',
        'Register the section use before operating on it', { eventId, sectionId })
    }
    return record
  }

  ensureSection(db: WriteView, event: ScheduledEvent,
    sectionId: string, action: Action): SectionRecord {
    const existing = this.findSection(db, event.id, sectionId)
    if (existing) return existing
    const record = ensureSectionRecord(event, sectionId, action.minute, action.actor, 'turnover', {
      start: event.teardown.start, end: event.teardown.end,
    })
    db.set('sections', record.id, record)
    return record
  }

  ensureSectionGate(db: WriteView, event: { id: string; revision: number }, sectionId: string): SectionGate {
    const id = sectionRecordId(event.id, sectionId)
    return db.get<SectionGate>('sectionGates', id) ?? newSectionGate(event, sectionId)
  }

  requireCorridor(db: WriteView, corridorId: string): CorridorRecord {
    const record = db.get<CorridorRecord>('corridors', identifier(corridorId, 'corridor id'))
    if (!record) throw new BusinessError('UNKNOWN_CORRIDOR', 'Corridor is not registered', { corridorId })
    return record
  }

  ensureCorridor(db: WriteView, corridorId: string, action: Action): CorridorRecord {
    const id = identifier(corridorId, 'corridor id')
    const existing = db.get<CorridorRecord>('corridors', id)
    if (existing) return existing
    const topology = this.service.agenda.corridor(id)
    if (topology) {
      const record = registerCorridor({
        id, name: topology.name, sectionIds: topology.sectionIds, zoneId: topology.zoneId ?? undefined,
      }, action.actor, action.minute)
      db.set('corridors', record.id, record)
      return record
    }
    // Runtime-only corridor: the first inspection/block must name both sides.
    throw new BusinessError('CORRIDOR_NOT_REGISTERED',
      'Register the shared corridor and its two sections first', { corridorId: id })
  }

  private persistSection(db: WriteView, record: SectionRecord): SectionRecord {
    db.emit('section.updated', record.eventId, {
      sectionId: record.sectionId, stage: record.stage, updatedAt: record.lastAction,
    })
    return db.set('sections', record.id, record)
  }
}
