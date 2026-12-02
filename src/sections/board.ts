import { BusinessError, identifier, textCompare } from '../domain.js'
import type { ReadView } from '../storage/ledger.js'
import type { Agenda, ScheduledEvent } from '../planning/agenda.js'
import type { FreightBooking } from '../operations/freight.js'
import type { Ticket } from '../visitors/tickets.js'
import {
  grantStatus, sectionReleaseBlockers,
  type AccessGrant, type CorridorRecord, type SectionGate, type SectionFitout, type SectionRecord,
} from './model.js'
import { corridorIsOpen } from './topology.js'

export interface SectionOccupancy {
  trucksInside: string[]
  attendance: number
}

export function sectionOccupancy(freight: Iterable<FreightBooking>, tickets: Iterable<Ticket>,
  eventId: string, sectionId: string): SectionOccupancy {
  const trucksInside = [...freight]
    .filter(item => item.eventId === eventId && item.state === 'inside' && item.sectionId === sectionId)
    .map(item => item.id).sort(textCompare)
  const attendance = [...tickets]
    .filter(item => item.eventId === eventId && item.state === 'inside' && item.sectionId === sectionId)
    .reduce((sum, item) => sum + item.party, 0)
  return { trucksInside, attendance }
}

export function sectionSummary(db: ReadView, agenda: Agenda, record: SectionRecord, now: number) {
  const event = db.get<ScheduledEvent>('events', record.eventId)
  const freight = db.list<FreightBooking>('freight').values()
  const tickets = db.list<Ticket>('tickets').values()
  const occupancy = sectionOccupancy(freight, tickets, record.eventId, record.sectionId)
  const blockers = sectionReleaseBlockers(record, {
    trucksStillInside: occupancy.trucksInside, attendance: occupancy.attendance,
  }, now)
  const topology = agenda.section(record.sectionId)
  return {
    id: record.id,
    eventId: record.eventId,
    eventTitle: event?.title ?? null,
    zoneId: record.zoneId,
    sectionId: record.sectionId,
    name: record.name,
    topologyName: topology?.name ?? record.name,
    personLimit: topology?.personLimit ?? null,
    purpose: record.purpose,
    start: record.start,
    end: record.end,
    stage: record.stage,
    registeredBy: record.registeredBy,
    registeredAt: record.registeredAt,
    startedAt: record.startedAt,
    clearedAt: record.clearedAt,
    releasedAt: record.releasedAt,
    releasedBy: record.releasedBy,
    lastAction: record.lastAction,
    checks: record.checks.length,
    checkReceipts: record.checks.map(check => ({ step: check.step, receipt: check.receipt, result: check.result, minute: check.minute })),
    openObstructions: record.obstructions.filter(o => o.resolvedAt === null).map(o => o.id),
    obstructions: record.obstructions,
    occupancy,
    blockers,
    canRelease: record.stage !== 'released' && blockers.length === 0,
    delivered: record.stage === 'released',
  }
}

export function corridorSummary(agenda: Agenda, record: CorridorRecord | undefined, id: string, now: number) {
  const topology = agenda.corridor(id)
  const fallback: CorridorRecord = record ?? {
    id, name: topology?.name ?? id, zoneId: topology?.zoneId ?? null,
    sectionIds: topology?.sectionIds ?? [], registeredBy: '-', registeredAt: 0,
    stage: 'registered', checks: [], obstructions: [], openedAt: null, openedBy: null, lastAction: null,
  }
  const openObstructions = fallback.obstructions.filter(o => o.resolvedAt === null)
  const latest = fallback.checks.at(-1) ?? null
  return {
    id: fallback.id,
    name: fallback.name,
    zoneId: fallback.zoneId ?? topology?.zoneId ?? null,
    sectionIds: [...fallback.sectionIds].sort(textCompare),
    stage: fallback.stage,
    open: corridorIsOpen(fallback, now),
    blocked: fallback.stage === 'blocked' || openObstructions.length > 0,
    openObstructionIds: openObstructions.map(o => o.id),
    obstructionCount: fallback.obstructions.length,
    latestInspection: latest ? { receipt: latest.receipt, result: latest.result, minute: latest.minute, actor: latest.actor } : null,
    openedAt: fallback.openedAt,
    openedBy: fallback.openedBy,
    lastAction: fallback.lastAction,
    obstructions: fallback.obstructions,
    checks: fallback.checks,
  }
}

export function grantSummary(grant: AccessGrant, now: number) {
  return { ...grant, status: grantStatus(grant, now) }
}

/** Where every section-bound booking/ticket is currently attributed. */
export function bindingView(db: ReadView, agenda: Agenda) {
  const events = db.list<ScheduledEvent>('events')
  const sections = [...db.list<SectionRecord>('sections').values()]
  const bookings = [...db.list<FreightBooking>('freight').values()]
    .filter(item => item.sectionId !== null)
    .sort((a, b) => a.createdAt - b.createdAt || textCompare(a.id, b.id))
  const tickets = [...db.list<Ticket>('tickets').values()]
    .filter(item => item.sectionId !== null)
    .sort((a, b) => a.issuedAt - b.issuedAt || textCompare(a.id, b.id))
  const bookingBindings = bookings.map(booking => {
    const event = events.get(booking.eventId)
    const predecessor = event ? agenda.predecessor([...events.values()], event) : undefined
    const predecessorSection = predecessor
      ? sections.find(record => record.eventId === predecessor.id && record.sectionId === booking.sectionId)
      : undefined
    const sectionRecord = sections.find(record =>
      record.eventId === booking.eventId && record.sectionId === booking.sectionId)
    return {
      bookingId: booking.id,
      eventId: booking.eventId,
      eventTitle: event?.title ?? null,
      vehicle: booking.vehicle,
      purpose: booking.purpose,
      state: booking.state,
      dockId: booking.dockId,
      bays: booking.bays,
      window: { start: booking.start, end: booking.end },
      sectionId: booking.sectionId,
      zoneId: event?.zoneId ?? sectionRecord?.zoneId ?? null,
      route: booking.route,
      grantId: booking.grantId,
      arrivedAt: booking.arrivedAt,
      departedAt: booking.departedAt,
      boundTo: {
        unit: 'section',
        zoneId: event?.zoneId ?? sectionRecord?.zoneId ?? null,
        sectionId: booking.sectionId,
        corridorId: booking.route.via === 'corridor' ? booking.route.corridorId : null,
        entryId: booking.route.via === 'direct' ? booking.route.entryId : null,
      },
      sectionStage: sectionRecord?.stage ?? null,
      targetDelivered: sectionRecord?.stage === 'released',
      predecessorSectionDelivered: predecessorSection?.stage === 'released',
      releasedAt: sectionRecord?.releasedAt ?? predecessorSection?.releasedAt ?? null,
    }
  })
  const ticketBindings = tickets.map(ticket => ({
    ticketId: ticket.id,
    eventId: ticket.eventId,
    holder: ticket.holder,
    party: ticket.party,
    ticketClass: ticket.ticketClass,
    state: ticket.state,
    sectionId: ticket.sectionId,
    enteredAt: ticket.enteredAt,
    exitedAt: ticket.exitedAt,
  }))
  return { bookingBindings, ticketBindings }
}

export function sectionBoardView(db: ReadView, agenda: Agenda, now: number, eventFilter?: string) {
  const records = [...db.list<SectionRecord>('sections').values()]
    .filter(record => !eventFilter || record.eventId === eventFilter)
    .sort((a, b) => {
      const ea = db.get<ScheduledEvent>('events', a.eventId)
      const eb = db.get<ScheduledEvent>('events', b.eventId)
      return (ea?.setup.start ?? a.start) - (eb?.setup.start ?? b.start)
        || a.sectionId.localeCompare(b.sectionId) || textCompare(a.id, b.id)
    })
  const sections = records.map(record => sectionSummary(db, agenda, record, now))

  const corridorIds = new Set<string>([
    ...agenda.topology.corridors.keys(),
    ...db.list<CorridorRecord>('corridors').keys(),
  ])
  const corridors = [...corridorIds]
    .map(id => corridorSummary(agenda, db.get<CorridorRecord>('corridors', id), id, now))
    .sort((a, b) => textCompare(a.id, b.id))
  const blockedCorridors = corridors.filter(item => item.blocked).map(item => item.id)

  const grants = [...db.list<AccessGrant>('grants').values()]
    .filter(grant => !eventFilter || grant.eventId === eventFilter)
    .sort((a, b) => a.start - b.start || textCompare(a.id, b.id))
    .map(grant => grantSummary(grant, now))

  const nextReleasable = sections
    .filter(item => item.canRelease)
    .sort((a, b) => (a.releasedAt ?? a.lastAction ?? 0) - (b.releasedAt ?? b.lastAction ?? 0)
      || textCompare(a.eventId + ':' + a.sectionId, b.eventId + ':' + b.sectionId))[0] ?? null

  const bindings = bindingView(db, agenda)
  const filteredBookings = eventFilter
    ? bindings.bookingBindings.filter(item => item.eventId === eventFilter)
    : bindings.bookingBindings
  const filteredTickets = eventFilter
    ? bindings.ticketBindings.filter(item => item.eventId === eventFilter)
    : bindings.ticketBindings

  return {
    asOf: now,
    sections,
    corridors,
    blockedCorridors,
    grants,
    nextReleasable: nextReleasable
      ? { eventId: nextReleasable.eventId, sectionId: nextReleasable.sectionId, recordId: nextReleasable.id,
          name: nextReleasable.name, purpose: nextReleasable.purpose, blockers: [] }
      : null,
    bindings: { bookings: filteredBookings, tickets: filteredTickets },
  }
}

/** Full corridor dossier, including the work on both served sides. */
export function corridorDetailView(db: ReadView, agenda: Agenda, corridorIdRaw: string, now: number) {
  const corridorId = identifier(corridorIdRaw, 'corridor id')
  const summary = corridorSummary(agenda, db.get<CorridorRecord>('corridors', corridorId), corridorId, now)
  const sectionIds = summary.sectionIds
  const freight = [...db.list<FreightBooking>('freight').values()]
  const tickets = [...db.list<Ticket>('tickets').values()]
  const sectionRecords = [...db.list<SectionRecord>('sections').values()]
  const events = db.list<ScheduledEvent>('events')

  const sides = sectionIds.map(sectionId => {
    const topology = agenda.section(sectionId)
    const flows = sectionRecords.filter(record => record.sectionId === sectionId)
    const sideEvents = new Map<string, ScheduledEvent>()
    for (const flow of flows) {
      const event = events.get(flow.eventId)
      if (event) sideEvents.set(event.id, event)
    }
    // Also surface scheduled work in the parent hall even before registration.
    const zoneId = topology?.zoneId ?? summary.zoneId
    if (zoneId) {
      for (const event of events.values()) {
        if (event.state === 'scheduled' && event.zoneId === zoneId) sideEvents.set(event.id, event)
      }
    }
    const jobs = [...sideEvents.values()].sort((a, b) => a.setup.start - b.setup.start || textCompare(a.id, b.id)).map(event => {
      const flow = flows.find(record => record.eventId === event.id)
      const gateId = event.id + '__' + sectionId
      const sectionGate = db.get<SectionGate>('sectionGates', gateId)
      const sectionFitout = db.get<SectionFitout>('sectionFitouts', gateId)
      const bookings = freight.filter(booking => booking.sectionId === sectionId && booking.eventId === event.id)
      const insideTickets = tickets.filter(ticket =>
        ticket.eventId === event.id && ticket.state === 'inside' && ticket.sectionId === sectionId)
      return {
        eventId: event.id,
        title: event.title,
        zoneId: event.zoneId,
        revision: event.revision,
        publicHours: event.publicHours,
        sectionFlow: flow ? sectionSummary(db, agenda, flow, now) : null,
        sectionFitout: sectionFitout ? {
          stage: sectionFitout.stage, acceptedAt: sectionFitout.acceptedAt,
          inspections: sectionFitout.inspections.length,
        } : null,
        sectionGate: sectionGate ? { stage: sectionGate.stage, openedAt: sectionGate.openedAt,
          channelAt: sectionGate.channelAt, holds: sectionGate.holds.filter(h => h.closedAt === null).map(h => h.id) } : null,
        bookings: bookings.map(booking => ({
          id: booking.id, vehicle: booking.vehicle, state: booking.state, purpose: booking.purpose,
          route: booking.route, arrivedAt: booking.arrivedAt,
        })),
        insideAudience: insideTickets.reduce((sum, ticket) => sum + ticket.party, 0),
        insideTickets: insideTickets.map(ticket => ({ id: ticket.id, party: ticket.party })),
      }
    })
    return {
      sectionId,
      name: topology?.name ?? sectionId,
      zoneId: topology?.zoneId ?? zoneId ?? null,
      personLimit: topology?.personLimit ?? null,
      flows: flows.map(record => sectionSummary(db, agenda, record, now)),
      jobs,
    }
  })

  const routedBookings = freight
    .filter(booking => booking.route.corridorId === corridorId)
    .sort((a, b) => a.start - b.start || textCompare(a.id, b.id))
    .map(booking => ({
      id: booking.id, eventId: booking.eventId, vehicle: booking.vehicle, state: booking.state,
      purpose: booking.purpose, sectionId: booking.sectionId, route: booking.route,
      window: { start: booking.start, end: booking.end }, arrivedAt: booking.arrivedAt,
    }))

  return { corridor: summary, affected: { sides, routedBookings } }
}

export function sectionDetailView(db: ReadView, agenda: Agenda, idRaw: string, now: number) {
  const id = identifier(idRaw, 'section record id')
  let record = db.get<SectionRecord>('sections', id)
  if (!record) {
    record = [...db.list<SectionRecord>('sections').values()].find(item =>
      item.sectionId === id || item.id === id)
  }
  if (!record) throw new BusinessError('UNKNOWN_SECTION_RECORD', 'Section registration does not exist', { id })
  const summary = sectionSummary(db, agenda, record, now)
  const event = db.get<ScheduledEvent>('events', record.eventId)
  const gateId = record.eventId + '__' + record.sectionId
  const sectionGate = db.get<SectionGate>('sectionGates', gateId)
  const sectionFitout = db.get<SectionFitout>('sectionFitouts', gateId)
  const bindings = bindingView(db, agenda)
  return {
    section: summary,
    event: event ?? null,
    topology: agenda.section(record.sectionId) ?? null,
    gate: sectionGate ?? null,
    fitout: sectionFitout ?? null,
    bookings: bindings.bookingBindings.filter(item =>
      item.eventId === record.eventId && item.sectionId === record.sectionId),
    tickets: bindings.ticketBindings.filter(item =>
      item.eventId === record.eventId && item.sectionId === record.sectionId),
  }
}
