import { BusinessError, requireCondition } from '../domain.js'
import { type Action, VenueState } from '../service-state.js'
import { acceptFitout, logReport, pendingTests, startFitout, type Fitout, type FitoutReport } from '../turnover/fitout.js'
import {
  acceptSectionFitout, logSectionReport, pendingSectionTests, startSectionFitout,
} from '../sections/section-fitout.js'
import { newSectionFitout, type SectionFitout } from '../sections/model.js'
import { evaluateSectionDelivery } from '../sections/routing.js'
import type { SectionRecord } from '../sections/model.js'

export class CommissioningDesk {
  constructor(private readonly service: VenueState) {}

  start(action: Action, eventId: string, sectionId?: string) {
    if (sectionId) return this.startSection(action, eventId, sectionId)
    return this.service.run(action, 'fitout-start', { eventId }, db => {
      const event = this.service.event(db, eventId)
      const record = db.get<Fitout>('fitouts', eventId)
      requireCondition(record, 'UNKNOWN_ITEM', 'No fit-out assigned')
      const previous = this.service.predecessorBlock(db, event, action.minute)
      const update = startFitout(record, event, action.actor, action.minute, previous)
      db.emit('fitout.started', eventId, { minute: action.minute, actor: action.actor.id })
      return db.set('fitouts', eventId, update)
    })
  }

  measure(action: Action, eventId: string, report: FitoutReport, sectionId?: string) {
    if (sectionId) return this.measureSection(action, eventId, sectionId, report)
    return this.service.run(action, 'fitout-measure', { eventId, report }, db => {
      const event = this.service.event(db, eventId)
      const record = db.get<Fitout>('fitouts', eventId)
      requireCondition(record, 'UNKNOWN_ITEM', 'No fit-out assigned')
      const update = logReport(record, event, action.actor, action.minute, report)
      db.emit('fitout.measurement', eventId, { latest: update.inspections.at(-1), pending: pendingTests(update) })
      return db.set('fitouts', eventId, update)
    })
  }

  accept(action: Action, eventId: string, sectionId?: string) {
    if (sectionId) return this.acceptSection(action, eventId, sectionId)
    return this.service.run(action, 'fitout-accept', { eventId }, db => {
      const event = this.service.event(db, eventId)
      const record = db.get<Fitout>('fitouts', eventId)
      requireCondition(record, 'UNKNOWN_ITEM', 'No fit-out assigned')
      const update = acceptFitout(record, event, action.actor, action.minute)
      db.emit('fitout.accepted', eventId, { minute: action.minute, actor: action.actor.id })
      return db.set('fitouts', eventId, update)
    })
  }

  private startSection(action: Action, eventId: string, sectionId: string) {
    return this.service.run(action, 'fitout-start', { eventId, sectionId }, db => {
      const event = this.service.event(db, eventId)
      const id = eventId + '__' + sectionId
      let record = db.get<SectionFitout>('sectionFitouts', id) ?? newSectionFitout(event, sectionId)
      const sections = [...db.list<SectionRecord>('sections').values()]
      const verdict = evaluateSectionDelivery(this.service.events(db), sections,
        this.service.agenda, event, sectionId, action.minute)
      const blocked = verdict.block !== null && verdict.block !== 'LEGACY_HANDOFF'
      if (verdict.block === 'LEGACY_HANDOFF') {
        const legacy = this.service.predecessorBlock(db, event, action.minute)
        if (legacy) throw new BusinessError('TURNOVER_PENDING', 'The prior event has not released the hall', { predecessor: legacy })
      }
      const update = startSectionFitout(record, event, action.actor, action.minute, blocked)
      record = update
      db.emit('fitout.started', eventId, { sectionId, minute: action.minute, actor: action.actor.id })
      return db.set('sectionFitouts', id, record)
    })
  }

  private measureSection(action: Action, eventId: string, sectionId: string, report: FitoutReport) {
    return this.service.run(action, 'fitout-measure', { eventId, sectionId, report }, db => {
      const event = this.service.event(db, eventId)
      const id = eventId + '__' + sectionId
      const record = db.get<SectionFitout>('sectionFitouts', id) ?? newSectionFitout(event, sectionId)
      const update = logSectionReport(record, event, action.actor, action.minute, report)
      db.emit('fitout.measurement', eventId, {
        sectionId, latest: update.inspections.at(-1), pending: pendingSectionTests(update),
      })
      return db.set('sectionFitouts', id, update)
    })
  }

  private acceptSection(action: Action, eventId: string, sectionId: string) {
    return this.service.run(action, 'fitout-accept', { eventId, sectionId }, db => {
      const event = this.service.event(db, eventId)
      const id = eventId + '__' + sectionId
      const record = db.get<SectionFitout>('sectionFitouts', id) ?? newSectionFitout(event, sectionId)
      const update = acceptSectionFitout(record, event, action.actor, action.minute)
      db.emit('fitout.accepted', eventId, { sectionId, minute: action.minute, actor: action.actor.id })
      return db.set('sectionFitouts', id, update)
    })
  }
}
