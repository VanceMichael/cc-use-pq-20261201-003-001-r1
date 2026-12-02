import { BusinessError } from '../domain.js'
import type { Agenda, ScheduledEvent } from '../planning/agenda.js'
import type { FreightBooking } from '../operations/freight.js'
import {
  grantStatus, matchingPassGrant, sectionDeliveryBlock,
  type AccessGrant, type CorridorRecord, type SectionRecord,
} from './model.js'
import { corridorIsOpen } from './topology.js'

export interface SectionDeliveryVerdict {
  predecessor: ScheduledEvent | null
  sectionId: string
  /**
   * null when the section is deliverable; a predecessor event id when its
   * section is still closed; the string 'LEGACY_HANDOFF' when the predecessor
   * is still managed by the original whole-hall handoff flow.
   */
  block: string | null
  managed: boolean
}

/**
 * Resolve whether the predecessor hall event has delivered the requested
 * section. Section-managed predecessors are checked per partition; legacy
 * predecessors (no section records) fall back to the whole-hall handoff.
 */
export function evaluateSectionDelivery(events: ScheduledEvent[], sections: Iterable<SectionRecord>,
  agenda: Agenda, event: ScheduledEvent, sectionId: string, minute: number): SectionDeliveryVerdict {
  const predecessor = agenda.predecessor(events, event)
  if (!predecessor) return { predecessor: null, sectionId, block: null, managed: false }
  const predecessorSections = [...sections].filter(record => record.eventId === predecessor.id)
  if (predecessorSections.length === 0) {
    return { predecessor, sectionId, block: 'LEGACY_HANDOFF', managed: false }
  }
  const record = predecessorSections.find(item => item.sectionId === sectionId)
  if (!record) {
    return { predecessor, sectionId, block: predecessor.id, managed: true }
  }
  return {
    predecessor, sectionId,
    block: sectionDeliveryBlock(predecessorSections, predecessor.id, sectionId, minute),
    managed: true,
  }
}

export function assertSectionDelivery(verdict: SectionDeliveryVerdict): void {
  if (verdict.block === null) return
  if (verdict.block === 'LEGACY_HANDOFF') {
    throw new BusinessError('TURNOVER_PENDING', 'Previous event has not released the hall', {
      predecessor: verdict.predecessor?.id, sectionId: verdict.sectionId,
    })
  }
  throw new BusinessError('TURNOVER_PENDING', 'The requested section has not been delivered by the previous event', {
    predecessor: verdict.block, sectionId: verdict.sectionId,
  })
}

/** Enforce corridor inspection + release for a vehicle route. */
export function assertCorridorRoute(corridors: Iterable<CorridorRecord>, agenda: Agenda,
  booking: FreightBooking, minute: number): void {
  if (booking.route.via !== 'corridor' || !booking.route.corridorId) return
  const corridorId = booking.route.corridorId
  const record = [...corridors].find(item => item.id === corridorId)
  if (!record) {
    if (agenda.corridor(corridorId)) {
      throw new BusinessError('CORRIDOR_NOT_INSPECTED', 'Shared corridor has not completed inspection and release', {
        corridorId, stage: 'registered',
      })
    }
    throw new BusinessError('UNKNOWN_CORRIDOR', 'Route uses an unknown shared corridor', { corridorId })
  }
  if (booking.sectionId && record.sectionIds.length && !record.sectionIds.includes(booking.sectionId)) {
    throw new BusinessError('ROUTE_SECTION_MISMATCH', 'Corridor does not serve the bound section', {
      corridorId, sectionId: booking.sectionId, sides: record.sectionIds,
    })
  }
  if (!corridorIsOpen(record, minute)) {
    const reasons: string[] = []
    if (record.stage !== 'open') reasons.push('CORRIDOR_NOT_RELEASED')
    if (record.obstructions.some(item => item.resolvedAt === null)) reasons.push('OPEN_OBSTRUCTION')
    if (!record.checks.some(check => check.result === 'pass')) reasons.push('CORRIDOR_NOT_INSPECTED')
    throw new BusinessError('CORRIDOR_BLOCKED', 'Vehicles on this route must wait for the shared corridor to pass inspection', {
      corridorId, stage: record.stage, reasons,
    })
  }
}

/** Validate time-sliced passage credentials attached to a booking. */
export function assertPassGrant(grants: Iterable<AccessGrant>, booking: FreightBooking, minute: number): void {
  if (booking.grantId) {
    const grant = [...grants].find(item => item.id === booking.grantId)
    requireGrant(grant, 'UNKNOWN_GRANT', 'Referenced passage credential does not exist', booking, minute)
    return
  }
  const grant = matchingPassGrant(grants, booking, minute)
  if (!grant) return
  const status = grantStatus(grant, minute)
  if (status !== 'active') {
    throw new BusinessError('PASS_GRANT_INVALID', 'Passage credential is not valid for this arrival time', {
      grantId: grant.id, status, start: grant.start, end: grant.end,
    })
  }
}

function requireGrant(grant: AccessGrant | undefined, code: string, message: string,
  booking: FreightBooking, minute: number): asserts grant is AccessGrant {
  if (!grant) throw new BusinessError(code, message, { grantId: booking.grantId })
  const status = grantStatus(grant, minute)
  if (status !== 'active') {
    throw new BusinessError('PASS_GRANT_INVALID', 'Passage credential is not valid for this arrival time', {
      grantId: grant.id, status, start: grant.start, end: grant.end,
    })
  }
  if (grant.sectionId && booking.sectionId && grant.sectionId !== booking.sectionId) {
    throw new BusinessError('GRANT_SECTION_MISMATCH', 'Credential is issued for another section', {
      grantId: grant.id, grantSection: grant.sectionId, sectionId: booking.sectionId,
    })
  }
}

/** Validate a door credential window for a section opening/scan. */
export function assertDoorGrant(grants: Iterable<AccessGrant>, eventId: string, sectionId: string,
  grantId: string | undefined, minute: number): AccessGrant | null {
  if (!grantId) return null
  const grant = [...grants].find(item => item.id === grantId)
  if (!grant) throw new BusinessError('UNKNOWN_GRANT', 'Referenced door credential does not exist', { grantId })
  if (grant.kind !== 'door') throw new BusinessError('GRANT_KIND_MISMATCH', 'Credential is not a door-opening grant', { grantId })
  if (grant.eventId && grant.eventId !== eventId) {
    throw new BusinessError('GRANT_EVENT_MISMATCH', 'Credential belongs to another activity', { grantId })
  }
  if (grant.sectionId !== sectionId) {
    throw new BusinessError('GRANT_SECTION_MISMATCH', 'Door credential is issued for another section', {
      grantId, grantSection: grant.sectionId, sectionId,
    })
  }
  const status = grantStatus(grant, minute)
  if (status !== 'active') {
    throw new BusinessError('DOOR_GRANT_INVALID', 'Door credential is not valid at this time', {
      grantId, status, start: grant.start, end: grant.end,
    })
  }
  return grant
}
