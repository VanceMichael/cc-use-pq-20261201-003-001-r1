import { BusinessError, requireCondition } from '../domain.js'
import { type Action, VenueState } from '../service-state.js'
import type { ScheduledEvent } from '../planning/agenda.js'
import type { WriteView } from '../storage/ledger.js'
import type { Fitout } from '../turnover/fitout.js'
import { roleIs } from '../turnover/handoff.js'
import { activeHolds, admission, close, hold, lift, open, type Gate } from './gate.js'
import { admit, exit, issue, ticketTotals, voidTicket, type Ticket, type TicketInput } from './tickets.js'
import {
  newSectionGate, type AccessGrant, type SectionGate, type SectionRecord, type SectionFitout,
} from '../sections/model.js'
import {
  closeSectionGate, openSectionGate, sectionAdmission, sectionHold, sectionLift,
} from '../sections/section-gate.js'
import { assertDoorGrant, evaluateSectionDelivery } from '../sections/routing.js'

export class AdmissionDesk {
  constructor(private readonly service: VenueState) {}

  issue(action: Action, data: TicketInput) {
    return this.service.run(action, 'ticket-issue', data, db => {
      const event = this.service.event(db, data.eventId)
      this.service.requireOrganizer(action.actor, event)
      const knownSections = new Set(this.service.agenda.sectionsOfZone(event.zoneId))
      const ticket = issue(event, data, action.minute, db.list<Ticket>('tickets').values(), knownSections)
      db.emit('ticket.issued', event.id, {
        ticket: ticket.id, party: ticket.party, class: ticket.ticketClass, sectionId: ticket.sectionId,
      })
      return db.set('tickets', ticket.id, ticket)
    })
  }

  void(action: Action, id: string, reason: string) {
    return this.service.run(action, 'ticket-void', { id, reason }, db => {
      const ticket = this.service.ticket(db, id)
      const event = this.service.event(db, ticket.eventId)
      this.service.requireOrganizer(action.actor, event)
      const value = voidTicket(ticket, reason)
      db.emit('ticket.void', event.id, { ticket: value.id, party: value.party })
      return db.set('tickets', id, value)
    })
  }

  open(action: Action, eventId: string, sectionId?: string, grantId?: string) {
    if (sectionId) return this.openSection(action, eventId, sectionId, grantId)
    return this.service.run(action, 'gate-open', { eventId }, db => {
      const event = this.service.event(db, eventId)
      const old = this.service.gate(db, event)
      const previous = this.service.predecessorBlock(db, event, action.minute)
      const fitout = db.get<Fitout>('fitouts', event.id)
      requireCondition(fitout?.stage === 'accepted' && fitout.revision === event.revision &&
        fitout.acceptedAt !== null && fitout.acceptedAt <= action.minute, 'FITOUT_PENDING', 'Event is not commissioned')
      const gate = open(old, event, action.actor, previous, action.minute)
      this.service.send(db, event, 'admissions-open', action.minute, 'Admissions are open')
      return this.writeGate(db, event, gate, 'gate.opened')
    })
  }

  close(action: Action, eventId: string, sectionId?: string) {
    if (sectionId) return this.closeSection(action, eventId, sectionId)
    return this.service.run(action, 'gate-close', { eventId }, db => {
      const event = this.service.event(db, eventId)
      const gate = close(this.service.gate(db, event), event, action.actor, action.minute)
      this.service.send(db, event, 'admissions-closed', action.minute, 'Admissions are closed')
      return this.writeGate(db, event, gate, 'gate.closed')
    })
  }

  hold(action: Action, eventId: string, id: string, reason: string, sectionId?: string) {
    if (sectionId) return this.holdSection(action, eventId, sectionId, id, reason)
    return this.service.run(action, 'gate-hold', { eventId, id, reason }, db => {
      const event = this.service.event(db, eventId)
      const old = this.service.gate(db, event)
      const gate = hold(old, event, action.actor, id, reason, action.minute)
      if (activeHolds(old, action.minute).length === 0) {
        this.service.send(db, event, 'admissions-held', action.minute, 'Admissions temporarily suspended')
      }
      return this.writeGate(db, event, gate, 'gate.hold-recorded', { holdId: id })
    })
  }

  lift(action: Action, eventId: string, id: string, sectionId?: string) {
    if (sectionId) return this.liftSection(action, eventId, sectionId, id)
    return this.service.run(action, 'gate-lift', { eventId, id }, db => {
      const event = this.service.event(db, eventId)
      const gate = lift(this.service.gate(db, event), event, action.actor, id, action.minute)
      const previous = this.service.predecessorBlock(db, event, action.minute)
      if (admission(gate, event, previous, action.minute).allowed) {
        this.service.send(db, event, 'admissions-restored', action.minute, 'Admissions have resumed')
      }
      return this.writeGate(db, event, gate, 'gate.hold-cleared', { holdId: id })
    })
  }

  scan(action: Action, ticketId: string, presentedEvent: string, sectionId?: string) {
    if (sectionId) return this.scanSection(action, ticketId, presentedEvent, sectionId)
    roleIs(action.actor, 'gate')
    return this.service.run(action, 'gate-scan', { ticketId, presentedEvent }, db => {
      const ticket = this.service.ticket(db, ticketId)
      requireCondition(ticket.eventId === presentedEvent, 'WRONG_EVENT', 'Ticket belongs to another event')
      const event = this.service.event(db, presentedEvent)
      const gate = this.service.gate(db, event)
      const previous = this.service.predecessorBlock(db, event, action.minute)
      const verdict = admission(gate, event, previous, action.minute)
      if (!verdict.allowed) throw new BusinessError('ENTRY_BLOCKED', 'Ticket cannot enter now', verdict)
      requireCondition(gate.lastAction === null || gate.lastAction <= action.minute,
        'OUT_OF_ORDER', 'Scan precedes latest gate action')
      const next = admit(ticket, event, action.minute)
      db.set('tickets', ticketId, next)
      db.set('gates', event.id, { ...gate, lastAction: action.minute })
      const totals = ticketTotals(db.list<Ticket>('tickets').values(), event)
      requireCondition(totals.inside <= event.audienceLimit, 'AUDIENCE_OVERFLOW', 'Audience limit exceeded')
      db.emit('gate.check-in', event.id, { ticket: ticketId, party: ticket.party, inside: totals.inside })
      return { ticket: next, inside: totals.inside }
    })
  }

  exit(action: Action, ticketId: string, presentedEvent: string) {
    roleIs(action.actor, 'gate')
    return this.service.run(action, 'gate-exit', { ticketId, presentedEvent }, db => {
      const ticket = this.service.ticket(db, ticketId)
      requireCondition(ticket.eventId === presentedEvent, 'WRONG_EVENT', 'Ticket belongs to another event')
      const event = this.service.event(db, ticket.eventId)
      const gate = this.service.gate(db, event)
      requireCondition(gate.lastAction === null || gate.lastAction <= action.minute,
        'OUT_OF_ORDER', 'Exit precedes latest gate action')
      db.set('tickets', ticketId, exit(ticket, action.minute))
      db.set('gates', event.id, { ...gate, lastAction: action.minute })
      const totals = ticketTotals(db.list<Ticket>('tickets').values(), event)
      db.emit('gate.check-out', event.id, { ticket: ticketId, party: ticket.party, inside: totals.inside })
      return { ticket: ticketId, inside: totals.inside }
    })
  }

  /* ------------------------- section-scoped gates ------------------------- */

  private sectionContext(db: WriteView, event: ScheduledEvent, sectionId: string, minute: number) {
    const id = event.id + '__' + sectionId
    const gate = db.get<SectionGate>('sectionGates', id) ?? newSectionGate(event, sectionId)
    const fitout = db.get<SectionFitout>('sectionFitouts', id)
    const fitoutAccepted = !!fitout && fitout.stage === 'accepted' && fitout.revision === event.revision &&
      fitout.acceptedAt !== null && fitout.acceptedAt <= minute
    const channelConfirmed = gate.channelAt !== null && gate.channelAt <= minute
    const sections = [...db.list<SectionRecord>('sections').values()]
    const verdict = evaluateSectionDelivery(this.service.events(db), sections,
      this.service.agenda, event, sectionId, minute)
    let deliveryBlock: string | null = verdict.block
    if (verdict.block === 'LEGACY_HANDOFF') {
      deliveryBlock = this.service.predecessorBlock(db, event, minute)
    }
    return { id, gate, fitoutAccepted, channelConfirmed, deliveryBlock }
  }

  private openSection(action: Action, eventId: string, sectionId: string, grantId?: string) {
    return this.service.run(action, 'gate-open', { eventId, sectionId, grantId }, db => {
      const event = this.service.event(db, eventId)
      const grants = [...db.list<AccessGrant>('grants').values()]
      assertDoorGrant(grants, event.id, sectionId, grantId, action.minute)
      const ctx = this.sectionContext(db, event, sectionId, action.minute)
      const gate = openSectionGate(ctx.gate, event, action.actor, {
        minute: action.minute,
        fitoutAccepted: ctx.fitoutAccepted,
        channelConfirmed: ctx.channelConfirmed,
        deliveryBlock: ctx.deliveryBlock,
      })
      this.service.send(db, event, 'section-opened', action.minute,
        'Section ' + sectionId + ' admissions are open')
      db.emit('gate.opened', event.id, { sectionId, stage: gate.stage, minute: gate.lastAction })
      return db.set('sectionGates', ctx.id, gate)
    })
  }

  private closeSection(action: Action, eventId: string, sectionId: string) {
    return this.service.run(action, 'gate-close', { eventId, sectionId }, db => {
      const event = this.service.event(db, eventId)
      const ctx = this.sectionContext(db, event, sectionId, action.minute)
      const gate = closeSectionGate(ctx.gate, event, action.actor, action.minute)
      db.emit('gate.closed', event.id, { sectionId, stage: gate.stage, minute: gate.lastAction })
      return db.set('sectionGates', ctx.id, gate)
    })
  }

  private holdSection(action: Action, eventId: string, sectionId: string, id: string, reason: string) {
    return this.service.run(action, 'gate-hold', { eventId, sectionId, id, reason }, db => {
      const event = this.service.event(db, eventId)
      const ctx = this.sectionContext(db, event, sectionId, action.minute)
      const gate = sectionHold(ctx.gate, event, action.actor, id, reason, action.minute)
      db.emit('gate.hold-recorded', event.id, { sectionId, holdId: id })
      return db.set('sectionGates', ctx.id, gate)
    })
  }

  private liftSection(action: Action, eventId: string, sectionId: string, id: string) {
    return this.service.run(action, 'gate-lift', { eventId, sectionId, id }, db => {
      const event = this.service.event(db, eventId)
      const ctx = this.sectionContext(db, event, sectionId, action.minute)
      const gate = sectionLift(ctx.gate, event, action.actor, id, action.minute)
      db.emit('gate.hold-cleared', event.id, { sectionId, holdId: id })
      return db.set('sectionGates', ctx.id, gate)
    })
  }

  private scanSection(action: Action, ticketId: string, presentedEvent: string, sectionId: string) {
    roleIs(action.actor, 'gate')
    return this.service.run(action, 'gate-scan', { ticketId, presentedEvent, sectionId }, db => {
      const ticket = this.service.ticket(db, ticketId)
      requireCondition(ticket.eventId === presentedEvent, 'WRONG_EVENT', 'Ticket belongs to another event')
      const event = this.service.event(db, presentedEvent)
      const ctx = this.sectionContext(db, event, sectionId, action.minute)
      const verdict = sectionAdmission(ctx.gate, event, ctx.deliveryBlock,
        ctx.fitoutAccepted, ctx.channelConfirmed, action.minute)
      if (!verdict.allowed) {
        throw new BusinessError('ENTRY_BLOCKED', 'Ticket cannot enter this section now',
          { sectionId, ...verdict })
      }
      requireCondition(ctx.gate.lastAction === null || ctx.gate.lastAction <= action.minute,
        'OUT_OF_ORDER', 'Scan precedes latest section gate action')
      let bound = ticket
      if (ticket.sectionId === null) {
        // First section scan attributes the party to that partition; immutable afterwards.
        bound = { ...ticket, sectionId }
      } else {
        if (ticket.sectionId !== sectionId) {
          throw new BusinessError('WRONG_SECTION', 'Ticket is bound to another section',
            { ticketSection: ticket.sectionId, requested: sectionId })
        }
      }
      const next = admit(bound, event, action.minute)
      db.set('tickets', ticketId, next)
      db.set('sectionGates', ctx.id, { ...ctx.gate, lastAction: action.minute })
      const totals = ticketTotals(db.list<Ticket>('tickets').values(), event)
      requireCondition(totals.inside <= event.audienceLimit, 'AUDIENCE_OVERFLOW', 'Audience limit exceeded')
      db.emit('gate.check-in', event.id, {
        ticket: ticketId, party: ticket.party, inside: totals.inside, sectionId,
      })
      return { ticket: next, inside: totals.inside, sectionId }
    })
  }

  private writeGate(db: WriteView, event: ScheduledEvent, gate: Gate, topic: string, extra: object = {}) {
    db.emit(topic, event.id, { stage: gate.stage, minute: gate.lastAction, ...extra })
    return db.set('gates', event.id, gate)
  }
}
