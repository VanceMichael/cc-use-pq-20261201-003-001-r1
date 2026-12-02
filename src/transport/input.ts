import { BusinessError, identifier, label, requireCondition } from '../domain.js'
import { eventKinds, zonesKinds, type EventProposal, type ResourcePool, type Site, type Zone } from '../planning/agenda.js'
import { purposes, type BookingInput } from '../operations/freight.js'
import { ticketClasses, type TicketInput } from '../visitors/tickets.js'
import type { FitoutReport } from '../turnover/fitout.js'
import { roles, type Operator } from '../turnover/handoff.js'

export type Fields = Record<string, unknown>

export function fields(data: unknown, name = 'request'): Fields {
  requireCondition(data !== null && typeof data === 'object' && !Array.isArray(data),
    'INVALID_BODY', name + ' must be a JSON object')
  return data as Fields
}

export function known(object: Fields, names: readonly string[]): Fields {
  const unexpected = Object.keys(object).filter(key => !names.includes(key))
  if (unexpected.length) throw new BusinessError('INVALID_BODY', 'Unknown fields are not accepted', { fields: unexpected })
  return object
}

export function string(object: Fields, key: string): string {
  const value = object[key]
  requireCondition(typeof value === 'string', 'INVALID_BODY', key + ' must be a string')
  return value
}

export function optionalString(object: Fields, ...keys: string[]): string | undefined {
  for (const key of keys) {
    const value = object[key]
    if (value !== undefined && value !== null) {
      requireCondition(typeof value === 'string', 'INVALID_BODY', key + ' must be a string')
      return value
    }
  }
  return undefined
}

export function optionalInteger(object: Fields, ...keys: string[]): number | undefined {
  for (const key of keys) {
    const value = object[key]
    if (value !== undefined && value !== null) {
      requireCondition(typeof value === 'number' && Number.isSafeInteger(value), 'INVALID_BODY', key + ' must be an integer')
      return value
    }
  }
  return undefined
}

export function integer(object: Fields, key: string): number {
  const value = object[key]
  requireCondition(typeof value === 'number' && Number.isSafeInteger(value), 'INVALID_BODY', key + ' must be an integer')
  return value
}

export function option<T extends string>(object: Fields, key: string, options: readonly T[]): T {
  const value = string(object, key)
  const parsed = options.find(item => item === value)
  requireCondition(parsed !== undefined, 'INVALID_BODY', key + ' must be one of: ' + options.join(', '))
  return parsed
}

function array(object: Fields, key: string): unknown[] {
  const value = object[key]
  requireCondition(Array.isArray(value), 'INVALID_BODY', key + ' must be an array')
  return value
}

export function timeRange(value: unknown) {
  const object = known(fields(value, 'time range'), ['start', 'end'])
  return { start: integer(object, 'start'), end: integer(object, 'end') }
}

export function eventProposal(value: unknown): EventProposal {
  const body = known(fields(value), [
    'id', 'title', 'kind', 'zoneId', 'organizerId', 'setup', 'publicHours', 'teardown', 'audienceLimit', 'crew', 'watts',
  ])
  return {
    id: identifier(string(body, 'id')),
    title: label(string(body, 'title')),
    kind: option(body, 'kind', eventKinds),
    zoneId: identifier(string(body, 'zoneId')),
    organizerId: identifier(string(body, 'organizerId')),
    setup: timeRange(body.setup),
    publicHours: timeRange(body.publicHours),
    teardown: timeRange(body.teardown),
    audienceLimit: integer(body, 'audienceLimit'),
    crew: integer(body, 'crew'),
    watts: integer(body, 'watts'),
  }
}

export function freightInput(value: unknown): BookingInput {
  const object = known(fields(value), ['id', 'eventId', 'vehicle', 'purpose', 'bays', 'start', 'end',
    'contact', 'cargo', 'sectionId', 'route', 'corridorId', 'entryId', 'grantId'])
  const route = object.route === undefined ? undefined : routeInput(object.route)
  return {
    id: identifier(string(object, 'id')), eventId: identifier(string(object, 'eventId')),
    vehicle: string(object, 'vehicle'), purpose: option(object, 'purpose', purposes),
    bays: integer(object, 'bays'), start: integer(object, 'start'), end: integer(object, 'end'),
    contact: string(object, 'contact'), cargo: string(object, 'cargo'),
    sectionId: object.sectionId === undefined ? undefined : identifier(string(object, 'sectionId'), 'section id'),
    route,
    corridorId: object.corridorId === undefined ? undefined : identifier(string(object, 'corridorId'), 'corridor id'),
    entryId: object.entryId === undefined ? undefined : identifier(string(object, 'entryId'), 'entrance id'),
    grantId: object.grantId === undefined ? undefined : identifier(string(object, 'grantId'), 'grant id'),
  }
}

function routeInput(value: unknown): BookingInput['route'] {
  if (typeof value === 'string') return value
  const object = known(fields(value, 'route'), ['via', 'kind', 'type', 'corridorId', 'entryId'])
  return {
    via: object.via === undefined ? undefined : string(object, 'via'),
    kind: object.kind === undefined ? undefined : string(object, 'kind'),
    type: object.type === undefined ? undefined : string(object, 'type'),
    corridorId: object.corridorId === undefined ? undefined : string(object, 'corridorId'),
    entryId: object.entryId === undefined ? undefined : string(object, 'entryId'),
  }
}

export function ticketInput(value: unknown): TicketInput {
  const body = known(fields(value), ['id', 'eventId', 'ticketClass', 'holder', 'party', 'sectionId'])
  return {
    id: identifier(string(body, 'id')), eventId: identifier(string(body, 'eventId')),
    ticketClass: option(body, 'ticketClass', ticketClasses), holder: string(body, 'holder'),
    party: integer(body, 'party'),
    sectionId: body.sectionId === undefined ? undefined : identifier(string(body, 'sectionId'), 'section id'),
  }
}

function pools(value: unknown): ResourcePool {
  const pool = known(fields(value), ['id', 'capacity'])
  return { id: identifier(string(pool, 'id')), capacity: integer(pool, 'capacity') }
}

function zone(value: unknown): Zone {
  const body = known(fields(value), ['id', 'name', 'kind', 'personLimit', 'dock', 'crewPool', 'powerBus'])
  return {
    id: identifier(string(body, 'id')), name: label(string(body, 'name')), kind: option(body, 'kind', zonesKinds),
    personLimit: integer(body, 'personLimit'), dock: identifier(string(body, 'dock')),
    crewPool: identifier(string(body, 'crewPool')), powerBus: identifier(string(body, 'powerBus')),
  }
}

export function siteConfig(value: unknown): Site {
  const body = known(fields(value, 'site'), [
    'zones', 'docks', 'crewPools', 'powerBuses',
    'sections', 'partitions', 'areas', 'corridors', 'passages', 'walkways', 'channels',
    'entrances', 'entries', 'vehicleGates', 'accessPoints',
  ])
  return {
    zones: array(body, 'zones').map(zone), docks: array(body, 'docks').map(pools),
    crewPools: array(body, 'crewPools').map(pools), powerBuses: array(body, 'powerBuses').map(pools),
    sections: Array.isArray(body.sections) ? body.sections as unknown[] : undefined,
    partitions: Array.isArray(body.partitions) ? body.partitions as unknown[] : undefined,
    areas: Array.isArray(body.areas) ? body.areas as unknown[] : undefined,
    corridors: Array.isArray(body.corridors) ? body.corridors as unknown[] : undefined,
    passages: Array.isArray(body.passages) ? body.passages as unknown[] : undefined,
    walkways: Array.isArray(body.walkways) ? body.walkways as unknown[] : undefined,
    channels: Array.isArray(body.channels) ? body.channels as unknown[] : undefined,
    entrances: Array.isArray(body.entrances) ? body.entrances as unknown[] : undefined,
    entries: Array.isArray(body.entries) ? body.entries as unknown[] : undefined,
    vehicleGates: Array.isArray(body.vehicleGates) ? body.vehicleGates as unknown[] : undefined,
    accessPoints: Array.isArray(body.accessPoints) ? body.accessPoints as unknown[] : undefined,
  }
}

export interface Credential extends Operator {
  token: string
}

export function operatorConfig(value: unknown): Credential[] {
  const data = fields(value, 'operators')
  known(data, ['operators'])
  return array(data, 'operators').map(value => {
    const object = known(fields(value), ['id', 'role', 'token'])
    const token = string(object, 'token')
    requireCondition(/^[A-Za-z0-9._~-]{24,128}$/.test(token), 'INVALID_CREDENTIAL', 'Invalid operator token format')
    return { id: identifier(string(object, 'id')), role: option(object, 'role', roles), token }
  })
}


export function fitoutReport(value: unknown): FitoutReport {
  const object = fields(value, 'report')
  const type = option(object, 'type', ['power', 'layout', 'egress'] as const)
  if (type === 'power') {
    known(object, ['type', 'measuredWatts', 'circuit'])
    return { type, measuredWatts: integer(object, 'measuredWatts'), circuit: string(object, 'circuit') }
  }
  if (type === 'layout') {
    known(object, ['type', 'installedPlaces', 'reference'])
    return { type, installedPlaces: integer(object, 'installedPlaces'), reference: string(object, 'reference') }
  }
  known(object, ['type', 'clear', 'inspection'])
  const clear = object.clear
  requireCondition(typeof clear === 'boolean', 'INVALID_BODY', 'clear must be a boolean')
  return { type, clear, inspection: string(object, 'inspection') }
}

/* ------------------------- partition / corridor ------------------------- */

export function sectionRegisterInput(value: unknown) {
  const body = known(fields(value), [
    'id', 'recordId', 'eventId', 'zoneId', 'zone', 'sectionId', 'section', 'partitionId',
    'name', 'title', 'purpose', 'usage', 'start', 'end',
  ])
  const id = optionalString(body, 'id', 'recordId')
  const eventId = optionalString(body, 'eventId')
  const zoneId = optionalString(body, 'zoneId', 'zone')
  const sectionId = optionalString(body, 'sectionId', 'section', 'partitionId')
  const purpose = optionalString(body, 'purpose', 'usage')
  requireCondition(id !== undefined, 'INVALID_BODY', 'id is required')
  requireCondition(eventId !== undefined, 'INVALID_BODY', 'eventId is required')
  requireCondition(zoneId !== undefined, 'INVALID_BODY', 'zoneId is required')
  requireCondition(sectionId !== undefined, 'INVALID_BODY', 'sectionId is required')
  requireCondition(purpose !== undefined, 'INVALID_BODY', 'purpose is required')
  return {
    id: identifier(id, 'section registration id'),
    eventId: identifier(eventId, 'event id'),
    zoneId: identifier(zoneId, 'zone id'),
    sectionId: identifier(sectionId, 'section id'),
    name: optionalString(body, 'name', 'title'),
    purpose: purpose,
    start: integer(body, 'start'),
    end: integer(body, 'end'),
  }
}

export function corridorRegisterInput(value: unknown) {
  const body = known(fields(value), [
    'id', 'corridorId', 'passageId', 'aisleId', 'name', 'title', 'sectionIds', 'sections', 'partitions',
    'sides', 'zoneIds', 'zones', 'zoneId', 'zone', 'areaIds',
  ])
  const rawIds = body.sectionIds ?? body.sections ?? body.partitions ?? body.sides ?? body.zoneIds ?? body.zones ?? body.areaIds
  requireCondition(Array.isArray(rawIds), 'INVALID_BODY', 'corridor must list its two sections')
  const sectionIds = (rawIds as unknown[]).map(item => typeof item === 'string'
    ? identifier(item, 'section id')
    : identifier(String((item as Record<string, unknown>)?.id ?? (item as Record<string, unknown>)?.sectionId ?? ''), 'section id'))
  const id = optionalString(body, 'id', 'corridorId', 'passageId', 'aisleId')
  requireCondition(id !== undefined, 'INVALID_BODY', 'id is required')
  const zoneId = optionalString(body, 'zoneId', 'zone')
  return {
    id: identifier(id, 'corridor id'),
    name: optionalString(body, 'name', 'title'),
    sectionIds,
    zoneId: zoneId ? identifier(zoneId, 'zone id') : undefined,
  }
}

export function grantInput(value: unknown) {
  const body = known(fields(value), [
    'id', 'grantId', 'kind', 'type', 'eventId', 'zoneId', 'sectionId', 'section', 'corridorId',
    'corridor', 'subjectType', 'subject', 'target', 'bookingId', 'booking', 'vehicle', 'start', 'end',
    'reason', 'note',
  ])
  const id = optionalString(body, 'id', 'grantId')
  const sectionId = optionalString(body, 'sectionId', 'section')
  requireCondition(id !== undefined, 'INVALID_BODY', 'id is required')
  requireCondition(sectionId !== undefined, 'INVALID_BODY', 'sectionId is required')
  const bookingId = optionalString(body, 'bookingId', 'booking')
  const corridorId = optionalString(body, 'corridorId', 'corridor')
  const zoneId = optionalString(body, 'zoneId')
  const eventId = optionalString(body, 'eventId')
  return {
    id: identifier(id, 'grant id'),
    kind: optionalString(body, 'kind'),
    type: optionalString(body, 'type'),
    eventId: eventId ? identifier(eventId, 'event id') : undefined,
    zoneId: zoneId ? identifier(zoneId, 'zone id') : undefined,
    sectionId: identifier(sectionId, 'section id'),
    corridorId: corridorId ? identifier(corridorId, 'corridor id') : undefined,
    subjectType: optionalString(body, 'subjectType'),
    subject: optionalString(body, 'subject'),
    target: optionalString(body, 'target'),
    bookingId: bookingId ? identifier(bookingId, 'booking id') : undefined,
    vehicle: optionalString(body, 'vehicle'),
    start: integer(body, 'start'),
    end: integer(body, 'end'),
    reason: optionalString(body, 'reason', 'note'),
  }
}

/** Read an optional sectionId field accepted by extended commands. */
export function optionalSectionId(object: Fields): string | undefined {
  const value = optionalString(object, 'sectionId', 'section', 'partitionId', 'areaId')
  return value === undefined ? undefined : identifier(value, 'section id')
}
