import { identifier, quantity, requireCondition } from '../domain.js'

/**
 * Physical partition topology for a hall that can be operated section by
 * section (for example an east and a west partition of the same hall).
 *
 * All topology is optional: a site without sections/corridors keeps the
 * original whole-hall behaviour exactly. Section and corridor records may
 * also be registered at runtime through the section/corridor commands.
 */

export interface SectionConfig {
  id: string
  zoneId: string
  name?: string
  personLimit?: number
  places?: number
  directEntry?: string
}

export interface CorridorConfig {
  id: string
  name?: string
  /** The section ids on both sides of the shared passage. */
  sectionIds: string[]
  zoneId?: string
}

export interface EntranceConfig {
  id: string
  name?: string
  /** Direct vehicle entrance serving one section (for example the east gate). */
  sectionId?: string
  /** Entrance that reaches the sections through a shared corridor. */
  corridorId?: string
  kind?: 'direct' | 'corridor' | 'gate' | string
}

export interface SiteTopology {
  sections?: SectionConfig[]
  corridors?: CorridorConfig[]
  entrances?: EntranceConfig[]
}

export interface SectionTopology {
  id: string
  zoneId: string
  name: string
  personLimit: number | null
  places: number | null
  directEntry: string | null
}

export interface CorridorTopology {
  id: string
  name: string
  sectionIds: string[]
  zoneId: string | null
}

export interface EntranceTopology {
  id: string
  name: string
  sectionId: string | null
  corridorId: string | null
  kind: 'direct' | 'corridor' | 'gate'
}

export interface Topology {
  sections: Map<string, SectionTopology>
  corridors: Map<string, CorridorTopology>
  entrances: Map<string, EntranceTopology>
  sectionsByZone: Map<string, string[]>
  corridorsBySection: Map<string, string[]>
}

function pick(object: Record<string, unknown>, keys: string[]): unknown {
  for (const key of keys) {
    const value = object[key]
    if (value !== undefined && value !== null) return value
  }
  return undefined
}

function asString(value: unknown): string | null {
  if (typeof value === 'string' && value.trim().length > 0) return value.trim()
  return null
}

function asInt(value: unknown, min = 1): number | null {
  if (typeof value === 'number' && Number.isSafeInteger(value)) {
    return quantity(value, 'topology limit', min, 1_000_000)
  }
  return null
}

function idList(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  const result: string[] = []
  for (const item of value) {
    if (typeof item === 'string') {
      if (item.trim()) result.push(identifier(item.trim(), 'topology reference'))
    } else if (item !== null && typeof item === 'object') {
      const record = item as Record<string, unknown>
      const id = asString(pick(record, ['id', 'sectionId', 'code', 'zoneId']))
      if (id) result.push(identifier(id, 'topology reference'))
    }
  }
  return [...new Set(result)]
}

function sectionConfig(raw: unknown): SectionTopology | null {
  if (raw === null || typeof raw !== 'object') return null
  const body = raw as Record<string, unknown>
  const id = asString(pick(body, ['id', 'code', 'sectionId']))
  const zoneId = asString(pick(body, ['zoneId', 'zone', 'hallId', 'parentZoneId', 'parentId']))
  if (!id || !zoneId) return null
  const limit = asInt(pick(body, ['personLimit', 'capacity', 'limit', 'audienceLimit']), 1)
  const places = asInt(pick(body, ['places', 'installedPlaces', 'seats', 'seatCount', 'placeCount']), 0)
  const directEntry = asString(pick(body, ['directEntry', 'entryId', 'gateId', 'entranceId', 'entry', 'gate']))
  return {
    id: identifier(id, 'section id'),
    zoneId: identifier(zoneId, 'zone id'),
    name: asString(pick(body, ['name', 'title', 'label'])) ?? id,
    personLimit: limit,
    places: places ?? null,
    directEntry,
  }
}

function corridorConfig(raw: unknown): CorridorTopology | null {
  if (raw === null || typeof raw !== 'object') return null
  const body = raw as Record<string, unknown>
  const id = asString(pick(body, ['id', 'corridorId', 'passageId', 'code']))
  if (!id) return null
  const sectionIds = idList(pick(body, ['sectionIds', 'sections', 'partitions', 'sides', 'zoneIds', 'zones', 'areas']))
  const zoneId = asString(pick(body, ['zoneId', 'zone', 'hallId', 'parentZoneId']))
  return {
    id: identifier(id, 'corridor id'),
    name: asString(pick(body, ['name', 'title', 'label'])) ?? id,
    sectionIds,
    zoneId: zoneId ? identifier(zoneId, 'zone id') : null,
  }
}

function entranceConfig(raw: unknown): EntranceTopology | null {
  if (raw === null || typeof raw !== 'object') return null
  const body = raw as Record<string, unknown>
  const id = asString(pick(body, ['id', 'entryId', 'gateId', 'entranceId', 'code']))
  if (!id) return null
  const sectionId = asString(pick(body, ['sectionId', 'section', 'partitionId']))
  const corridorId = asString(pick(body, ['corridorId', 'corridor', 'passageId']))
  const kindRaw = asString(pick(body, ['kind', 'type', 'route']))?.toLowerCase()
  const kind: EntranceTopology['kind'] = kindRaw === 'corridor' || kindRaw === 'passage'
    ? 'corridor'
    : kindRaw === 'gate' || kindRaw === 'door' ? 'gate' : 'direct'
  return {
    id: identifier(id, 'entrance id'),
    name: asString(pick(body, ['name', 'title', 'label'])) ?? id,
    sectionId: sectionId ? identifier(sectionId, 'section id') : null,
    corridorId: corridorId ? identifier(corridorId, 'corridor id') : null,
    kind,
  }
}

/**
 * Build the normalized topology. Lenient about the exact config key names so
 * that site files and in-process site objects from different callers load.
 */
export function normalizeTopology(site: unknown): Topology {
  const source = (site ?? {}) as Record<string, unknown>
  const sections = new Map<string, SectionTopology>()
  for (const raw of Array.isArray(source.sections) ? source.sections
    : Array.isArray(source.partitions) ? source.partitions
      : Array.isArray(source.areas) ? source.areas : []) {
    const section = sectionConfig(raw)
    if (section) sections.set(section.id, section)
  }
  const corridors = new Map<string, CorridorTopology>()
  for (const raw of Array.isArray(source.corridors) ? source.corridors
    : Array.isArray(source.passages) ? source.passages
      : Array.isArray(source.walkways) ? source.walkways
        : Array.isArray(source.channels) ? source.channels : []) {
    const corridor = corridorConfig(raw)
    if (corridor) corridors.set(corridor.id, corridor)
  }
  const entrances = new Map<string, EntranceTopology>()
  for (const raw of Array.isArray(source.entrances) ? source.entrances
    : Array.isArray(source.entries) ? source.entries
      : Array.isArray(source.vehicleGates) ? source.vehicleGates
        : Array.isArray(source.accessPoints) ? source.accessPoints
          : Array.isArray(source.gates) && !Array.isArray((source as { zones?: unknown }).zones) ? source.gates : []) {
    const entrance = entranceConfig(raw)
    if (entrance) entrances.set(entrance.id, entrance)
  }

  const sectionsByZone = new Map<string, string[]>()
  for (const section of sections.values()) {
    const list = sectionsByZone.get(section.zoneId) ?? []
    list.push(section.id)
    sectionsByZone.set(section.zoneId, list)
  }
  const corridorsBySection = new Map<string, string[]>()
  for (const corridor of corridors.values()) {
    for (const sectionId of corridor.sectionIds) {
      const list = corridorsBySection.get(sectionId) ?? []
      if (!list.includes(corridor.id)) list.push(corridor.id)
      corridorsBySection.set(sectionId, list)
    }
  }
  return { sections, corridors, entrances, sectionsByZone, corridorsBySection }
}

export function validateTopologyReferences(topology: Topology, knownZones: Set<string>): void {
  for (const section of topology.sections.values()) {
    requireCondition(knownZones.has(section.zoneId), 'BAD_SITE',
      'Section ' + section.id + ' references unknown zone ' + section.zoneId)
    if (section.directEntry) {
      requireCondition(topology.entrances.has(section.directEntry), 'BAD_SITE',
        'Section ' + section.id + ' references unknown entrance ' + section.directEntry)
    }
  }
  for (const corridor of topology.corridors.values()) {
    for (const sectionId of corridor.sectionIds) {
      requireCondition(topology.sections.has(sectionId), 'BAD_SITE',
        'Corridor ' + corridor.id + ' references unknown section ' + sectionId)
    }
    if (corridor.zoneId) requireCondition(knownZones.has(corridor.zoneId), 'BAD_SITE',
      'Corridor ' + corridor.id + ' references unknown zone ' + corridor.zoneId)
  }
  for (const entrance of topology.entrances.values()) {
    if (entrance.sectionId) requireCondition(topology.sections.has(entrance.sectionId), 'BAD_SITE',
      'Entrance ' + entrance.id + ' references unknown section ' + entrance.sectionId)
    if (entrance.corridorId) requireCondition(topology.corridors.has(entrance.corridorId), 'BAD_SITE',
      'Entrance ' + entrance.id + ' references unknown corridor ' + entrance.corridorId)
  }
}

/** Corridor state is usable for vehicle routes only once released and clear. */
export function corridorIsOpen(record: {
  stage: string
  obstructions: { resolvedAt: number | null }[]
  checks: { result: string; minute: number }[]
}, minute: number): boolean {
  if (record.stage !== 'open') return false
  if (record.obstructions.some(item => item.resolvedAt === null)) return false
  const latest = record.checks.at(-1)
  return !!latest && latest.result === 'pass' && latest.minute <= minute
}
