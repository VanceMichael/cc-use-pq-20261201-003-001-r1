import assert from 'node:assert/strict'
import test from 'node:test'
import { randomBytes } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { TestContext } from 'node:test'
import { startService } from '../src/main.js'
import type { Site } from '../src/planning/agenda.js'
import type { Credential } from '../src/transport/input.js'
import type { Role } from '../src/turnover/handoff.js'

/**
 * Milestone 02 scenario: one hall split into east/west sections, a shared
 * corridor between them and a direct east-gate entrance. The previous event
 * still occupies the west side while its east side is delivered first; the
 * next event receives east materials and opens section by section.
 */
const site: Site = {
  zones: [
    { id: 'hall', name: 'Riverside Hall', kind: 'hall', personLimit: 120,
      dock: 'hall-dock', crewPool: 'main-crew', powerBus: 'main-power' },
  ],
  docks: [{ id: 'hall-dock', capacity: 4 }],
  crewPools: [{ id: 'main-crew', capacity: 12 }],
  powerBuses: [{ id: 'main-power', capacity: 2000 }],
  sections: [
    { id: 'east', zoneId: 'hall', name: 'East Section', personLimit: 60, directEntry: 'east-gate' },
    { id: 'west', zoneId: 'hall', name: 'West Section', personLimit: 60 },
  ],
  corridors: [
    { id: 'shared', name: 'Shared East-West Aisle', sectionIds: ['east', 'west'], zoneId: 'hall' },
  ],
  entrances: [
    { id: 'east-gate', name: 'East Vehicle Gate', kind: 'direct', sectionId: 'east' },
  ],
}

const assignments: [string, Role][] = [
  ['org', 'organizer'], ['yardman', 'logistics'], ['crew', 'facilities'],
  ['tech', 'electrical'], ['examiner', 'inspector'], ['gate', 'gate'],
]

interface Reply { status: number; data: any }

async function ground(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), 'venue-sections-'))
  const database = join(directory, 'venue.sqlite')
  const credentials: Credential[] = assignments.map(([id, role]) => ({ id, role, token: randomBytes(32).toString('hex') }))
  const tokenMap = new Map(credentials.map(c => [c.id, c.token]))
  let now = 100
  const options = {
    database, credentials, site, host: '127.0.0.1', port: 0,
    currentMinute: () => now,
    onError: (error: unknown) => { console.error('server error', error) },
  }
  let service = await startService(options)
  let sequence = 0

  t.after(async () => {
    await service.stop()
    await rm(directory, { recursive: true, force: true })
  })

  async function request(route: string, user?: string, body?: unknown): Promise<Reply> {
    const headers: Record<string, string> = {}
    if (user) headers.authorization = 'Bearer ' + tokenMap.get(user)
    if (body !== undefined) headers['content-type'] = 'application/json'
    const res = await fetch('http://127.0.0.1:' + service.port + route, {
      method: body === undefined ? 'GET' : 'POST', headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    return { status: res.status, data: await res.json() }
  }

  async function command(user: string, type: string, data: unknown, extra: Record<string, unknown> = {}): Promise<Reply> {
    return request('/v1/commands', user, { commandId: 'k' + ++sequence, type, data, ...extra })
  }

  async function ok(user: string, type: string, data: unknown, extra: Record<string, unknown> = {}) {
    const res = await command(user, type, data, extra)
    assert.equal(res.status, 200, JSON.stringify(res.data))
    return res.data
  }

  async function denied(code: string, user: string, type: string, data: unknown, extra: Record<string, unknown> = {}) {
    const res = await command(user, type, data, extra)
    assert.notEqual(res.status, 200, 'expected failure for ' + type + ' ' + JSON.stringify(data))
    assert.equal(res.data.error.code, code, JSON.stringify(res.data))
    return res.data.error.detail
  }

  async function commissionWhole(eventId: string, audienceLimit: number, watts: number) {
    await ok('crew', 'fitout-start', { eventId })
    await ok('tech', 'fitout-measure', { eventId, report: { type: 'power', measuredWatts: watts - 1, circuit: 'hall' } })
    await ok('crew', 'fitout-measure', { eventId, report: { type: 'layout', installedPlaces: audienceLimit, reference: 'Hall plan' } })
    await ok('examiner', 'fitout-measure', { eventId, report: { type: 'egress', clear: true, inspection: 'All exits clear' } })
    await ok('examiner', 'fitout-accept', { eventId })
  }

  async function commissionSection(eventId: string, sectionId: string, places: number, watts: number) {
    await ok('crew', 'fitout-start', { eventId, sectionId })
    await ok('tech', 'fitout-measure', { eventId, sectionId, report: { type: 'power', measuredWatts: watts - 1, circuit: sectionId } })
    await ok('crew', 'fitout-measure', { eventId, sectionId, report: { type: 'layout', installedPlaces: places, reference: sectionId + ' seating map' } })
    await ok('examiner', 'fitout-measure', { eventId, sectionId, report: { type: 'egress', clear: true, inspection: sectionId + ' aisle checked' } })
    await ok('examiner', 'fitout-accept', { eventId, sectionId })
  }

  return {
    request, command, ok, denied, commissionWhole, commissionSection,
    time(value: number) { now = value },
    async reopen() {
      await service.stop()
      service = await startService(options)
    },
  }
}

test('east section is delivered first, corridor routes wait for inspection, west keeps the old occupation', async t => {
  const v = await ground(t)

  // Two adjacent activities on the same hall (whole-hall schedule mode preserved).
  await v.ok('org', 'schedule', {
    id: 'prev', title: 'Previous Whole-Hall Fair', kind: 'fair', zoneId: 'hall', organizerId: 'org',
    setup: { start: 100, end: 110 }, publicHours: { start: 110, end: 130 }, teardown: { start: 130, end: 150 },
    audienceLimit: 100, crew: 4, watts: 200,
  })
  await v.ok('org', 'schedule', {
    id: 'next', title: 'Next Split-Section Expo', kind: 'fair', zoneId: 'hall', organizerId: 'org',
    setup: { start: 150, end: 160 }, publicHours: { start: 160, end: 180 }, teardown: { start: 180, end: 185 },
    audienceLimit: 120, crew: 6, watts: 300,
  })

  // The previous event ran the whole hall: commission and admit its west party.
  v.time(100)
  await v.commissionWhole('prev', 100, 200)
  v.time(105)
  await v.ok('org', 'ticket-issue', {
    id: 'p-west-group', eventId: 'prev', ticketClass: 'standard', holder: 'West visitors', party: 10, sectionId: 'west',
  })
  v.time(110)
  await v.ok('gate', 'gate-open', { eventId: 'prev' })
  v.time(115)
  await v.ok('gate', 'gate-scan', { ticketId: 'p-west-group', eventId: 'prev' })
  v.time(130)
  await v.ok('gate', 'gate-close', { eventId: 'prev' })

  // West cleanup truck is registered with its immutable west binding and corridor route.
  v.time(129)
  await v.ok('org', 'dock-reserve', {
    id: 'p-west-truck', eventId: 'prev', vehicle: 'PWEST-1', purpose: 'outbound', bays: 1,
    start: 130, end: 145, contact: 'Cleanup', cargo: 'West stands', sectionId: 'west',
    route: { via: 'corridor', corridorId: 'shared' },
  })

  // The shared corridor passes inspection and is released before the west truck uses it.
  v.time(128)
  await v.ok('examiner', 'corridor-inspect', { corridorId: 'shared', receipt: 'corr-initial' })
  v.time(129)
  await v.ok('crew', 'corridor-open', { corridorId: 'shared' })
  v.time(130)
  await v.ok('yardman', 'dock-arrive', { bookingId: 'p-west-truck', vehicle: 'PWEST-1' })

  // Operators register each section's purpose and interval for the previous event.
  v.time(132)
  await v.ok('org', 'section-register', {
    id: 'p-east-reg', eventId: 'prev', zoneId: 'hall', sectionId: 'east', name: 'East',
    purpose: 'teardown-clearance', start: 130, end: 150,
  })
  await v.ok('org', 'section-register', {
    id: 'p-west-reg', eventId: 'prev', zoneId: 'hall', sectionId: 'west', name: 'West',
    purpose: 'teardown-clearance', start: 130, end: 150,
  })

  // East completes its own clearance results and is delivered.
  v.time(133)
  await v.ok('yardman', 'section-sign', { eventId: 'prev', sectionId: 'east', step: 'clear', receipt: 'pe-clear' })
  v.time(134)
  await v.ok('crew', 'section-sign', { eventId: 'prev', sectionId: 'east', step: 'clean', receipt: 'pe-clean' })
  v.time(135)
  await v.ok('tech', 'section-sign', { eventId: 'prev', sectionId: 'east', step: 'isolate', receipt: 'pe-isolate' })
  v.time(136)
  await v.ok('examiner', 'section-sign', { eventId: 'prev', sectionId: 'east', step: 'inspect', receipt: 'pe-inspect' })

  const boardAt136 = (await v.request('/v1/operations', 'crew')).data
  assert.equal(boardAt136.sectionBoard.nextReleasable.eventId, 'prev')
  assert.equal(boardAt136.sectionBoard.nextReleasable.sectionId, 'east')
  assert.deepEqual(boardAt136.sectionBoard.blockedCorridors, [])
  const nextArea = (await v.request('/v1/sections/next', 'crew')).data.nextReleasable
  assert.equal(nextArea.sectionId, 'east')

  v.time(137)
  const eastRelease = await v.ok('crew', 'section-release', { eventId: 'prev', sectionId: 'east' },
    { commandId: 'east-release-cmd' })
  assert.equal(eastRelease.result.stage, 'released')
  assert.equal(eastRelease.result.releasedAt, 137)

  // A newly registered corridor obstacle blocks reopening; both sides' work is visible.
  v.time(138)
  await v.ok('yardman', 'corridor-block', {
    corridorId: 'shared', obstructionId: 'cob-1', description: 'West cleanup cart crossing the aisle',
  })
  const reopenBlocked = await v.denied('OPEN_OBSTRUCTION', 'crew', 'corridor-open', { corridorId: 'shared' })
  assert.equal(reopenBlocked, null)
  const blockedBoard = (await v.request('/v1/operations', 'crew')).data.sectionBoard
  assert.deepEqual(blockedBoard.blockedCorridors, ['shared'])
  const dossier = (await v.request('/v1/corridors/shared', 'crew')).data.corridor
  assert.equal(dossier.blocked, true)
  assert.deepEqual(dossier.sectionIds, ['east', 'west'])
  const detail = (await v.request('/v1/passages/shared', 'crew')).data
  const sideIds = detail.affected.sides.map((s: { sectionId: string }) => s.sectionId).sort()
  assert.deepEqual(sideIds, ['east', 'west'])
  const westSide = detail.affected.sides.find((s: { sectionId: string }) => s.sectionId === 'west')
  const westJob = westSide.jobs.find((j: { eventId: string }) => j.eventId === 'prev')
  assert.ok(westJob, 'west side shows the previous event work')
  assert.deepEqual(westJob.bookings.map((b: { id: string }) => b.id), ['p-west-truck'])
  assert.equal(westJob.insideAudience, 10)
  assert.ok(detail.affected.routedBookings.some((b: { id: string }) => b.id === 'p-west-truck'))

  // Resolve the obstacle, re-inspect and release the corridor again.
  v.time(140)
  await v.ok('crew', 'corridor-resolve', { corridorId: 'shared', obstructionId: 'cob-1' })
  v.time(141)
  await v.ok('examiner', 'corridor-inspect', { corridorId: 'shared', receipt: 'corr-recheck' })
  v.time(142)
  await v.ok('crew', 'corridor-open', { corridorId: 'shared' })
  assert.equal((await v.request('/v1/corridors/shared', 'crew')).data.corridor.open, true)

  // The next event reserves east deliveries: one direct via the east gate, one via corridor.
  v.time(149)
  await v.ok('org', 'dock-reserve', {
    id: 'n-east-direct', eventId: 'next', vehicle: 'NED-01', purpose: 'inbound', bays: 1,
    start: 150, end: 154, contact: 'East vendor', cargo: 'East display', sectionId: 'east',
    route: { via: 'direct', entryId: 'east-gate' },
  })
  await v.ok('org', 'dock-reserve', {
    id: 'n-east-cor', eventId: 'next', vehicle: 'NEC-02', purpose: 'inbound', bays: 1,
    start: 150, end: 155, contact: 'Freight', cargo: 'Shared aisle load', sectionId: 'east',
    route: { via: 'corridor', corridorId: 'shared' },
  })
  await v.ok('org', 'dock-reserve', {
    id: 'n-west-cor', eventId: 'next', vehicle: 'NWC-03', purpose: 'inbound', bays: 1,
    start: 150, end: 155, contact: 'West vendor', cargo: 'West display', sectionId: 'west',
    route: { via: 'corridor', corridorId: 'shared' },
  })
  await v.ok('org', 'dock-reserve', {
    id: 'n-east-late', eventId: 'next', vehicle: 'NEL-04', purpose: 'inbound', bays: 1,
    start: 156, end: 159, contact: 'Late vendor', cargo: 'Extra kit', sectionId: 'east',
    route: { via: 'direct', entryId: 'east-gate' },
  })
  await v.ok('org', 'dock-reserve', {
    id: 'n-east-cor3', eventId: 'next', vehicle: 'NEC-05', purpose: 'inbound', bays: 1,
    start: 156, end: 159, contact: 'Freight', cargo: 'Second corridor load', sectionId: 'east',
    route: { via: 'corridor', corridorId: 'shared' },
  })

  // Time-sliced credentials: passage for the two east vehicles and a door grant.
  await v.ok('gate', 'access-grant', {
    id: 'grant-nec', kind: 'passage', eventId: 'next', sectionId: 'east', corridorId: 'shared',
    bookingId: 'n-east-cor', start: 150, end: 155, reason: 'East corridor delivery window',
  })
  await v.ok('gate', 'pass-issue', {
    id: 'grant-ned', kind: 'passage', sectionId: 'east', bookingId: 'n-east-direct',
    start: 150, end: 154,
  })
  await v.ok('gate', 'access-grant', {
    id: 'grant-nel-expired', kind: 'passage', sectionId: 'east', bookingId: 'n-east-late',
    start: 150, end: 155,
  })
  await v.ok('gate', 'access-grant', {
    id: 'grant-east-door', kind: 'door', eventId: 'next', sectionId: 'east',
    start: 160, end: 170, reason: 'East admission shift',
  })

  // Whole-hall headcount commitment: 60 east + 60 west = the 120 hall limit
  // (each ticket party is bounded by the domain's per-ticket maximum).
  await v.ok('org', 'ticket-issue', {
    id: 'n-east-a', eventId: 'next', ticketClass: 'standard', holder: 'East audience A', party: 30, sectionId: 'east',
  })
  await v.ok('org', 'ticket-issue', {
    id: 'n-east-b', eventId: 'next', ticketClass: 'standard', holder: 'East audience B', party: 30, sectionId: 'east',
  })
  await v.ok('org', 'ticket-issue', {
    id: 'n-west-a', eventId: 'next', ticketClass: 'standard', holder: 'West audience A', party: 30, sectionId: 'west',
  })
  await v.ok('org', 'ticket-issue', {
    id: 'n-west-b', eventId: 'next', ticketClass: 'standard', holder: 'West audience B', party: 30, sectionId: 'west',
  })
  await v.denied('TICKET_CAPACITY', 'org', 'ticket-issue', {
    id: 'n-over', eventId: 'next', ticketClass: 'standard', holder: 'Overflow', party: 1, sectionId: 'east',
  })

  // At 150 the delivered east section accepts both direct and corridor vehicles.
  v.time(150)
  await v.ok('yardman', 'dock-arrive', { bookingId: 'n-east-direct', vehicle: 'NED-01' })
  await v.ok('yardman', 'dock-arrive', { bookingId: 'n-east-cor', vehicle: 'NEC-02' })

  // West is still occupied by the previous event: its next-event vehicle is held.
  const westBlock = await v.denied('TURNOVER_PENDING', 'yardman', 'dock-arrive',
    { bookingId: 'n-west-cor', vehicle: 'NWC-03' })
  assert.equal(westBlock.sectionId, 'west')

  // The corridor is blocked again at 155; corridor-routed and expired-grant arrivals wait.
  v.time(155)
  await v.ok('yardman', 'corridor-block', {
    corridorId: 'shared', obstructionId: 'cob-2', description: 'Second load staged in aisle',
  })
  v.time(156)
  await v.denied('CORRIDOR_BLOCKED', 'yardman', 'dock-arrive', { bookingId: 'n-east-cor3', vehicle: 'NEC-05' })
  await v.denied('PASS_GRANT_INVALID', 'yardman', 'dock-arrive', { bookingId: 'n-east-late', vehicle: 'NEL-04' })

  // Clear the new corridor obstacle and re-release; the waiting corridor truck enters at 158.
  v.time(157)
  await v.ok('crew', 'corridor-resolve', { corridorId: 'shared', obstructionId: 'cob-2' })
  v.time(158)
  await v.ok('examiner', 'corridor-inspect', { corridorId: 'shared', receipt: 'corr-final' })
  await v.ok('crew', 'corridor-open', { corridorId: 'shared' })
  await v.ok('yardman', 'dock-arrive', { bookingId: 'n-east-cor3', vehicle: 'NEC-05' })

  // The next event also registers both partition uses and intervals.
  v.time(149)
  await v.ok('org', 'section-register', {
    id: 'n-east-reg', eventId: 'next', zoneId: 'hall', sectionId: 'east', name: 'East',
    purpose: 'fitout-and-admission', start: 150, end: 180,
  })
  await v.ok('org', 'section-register', {
    id: 'n-west-reg', eventId: 'next', zoneId: 'hall', sectionId: 'west', name: 'West',
    purpose: 'fitout-and-admission', start: 150, end: 180,
  })

  // East side completes its own measurements and corridor confirmation.
  v.time(158)
  await v.commissionSection('next', 'east', 60, 300)
  await v.ok('examiner', 'section-channel-confirm', {
    eventId: 'next', sectionId: 'east', receipt: 'channel-east-ok', corridorId: 'shared',
  })

  // West commissioning cannot start until the previous west section is delivered.
  v.time(150)
  await v.denied('TURNOVER_PENDING', 'crew', 'fitout-start', { eventId: 'next', sectionId: 'west' })

  // East gate opens with its time-sliced door credential; west cannot open yet.
  v.time(160)
  const openEast = await v.ok('gate', 'gate-open', { eventId: 'next', sectionId: 'east', grantId: 'grant-east-door' })
  assert.equal(openEast.result.stage, 'open')
  const westOpen = await v.denied('OPEN_BLOCKED', 'gate', 'gate-open', { eventId: 'next', sectionId: 'west' })
  assert.ok(westOpen.reasons.includes('FITOUT_PENDING'))
  assert.ok(westOpen.reasons.includes('CHANNEL_NOT_CONFIRMED'))
  assert.ok(westOpen.reasons.includes('TURNOVER_PENDING'))

  // East audience enters against the east section gate; the hall-wide cap still applies.
  const scanEastA = await v.ok('gate', 'gate-scan', { ticketId: 'n-east-a', eventId: 'next', sectionId: 'east' })
  assert.equal(scanEastA.result.inside, 30)
  assert.equal(scanEastA.result.ticket.sectionId, 'east')
  const scanEastB = await v.ok('gate', 'gate-scan', { ticketId: 'n-east-b', eventId: 'next', sectionId: 'east' })
  assert.equal(scanEastB.result.inside, 60)
  assert.equal(scanEastB.result.ticket.sectionId, 'east')
  await v.denied('WRONG_SECTION', 'gate', 'gate-scan',
    { ticketId: 'n-west-a', eventId: 'next', sectionId: 'east' })

  // Now the previous west side finishes: truck leaves, audience exits, signs and release.
  v.time(146)
  await v.ok('yardman', 'dock-depart', { bookingId: 'p-west-truck', dockId: 'hall-dock' })
  v.time(147)
  await v.ok('gate', 'gate-exit', { ticketId: 'p-west-group', eventId: 'prev' })
  v.time(144)
  await v.ok('yardman', 'section-sign', { eventId: 'prev', sectionId: 'west', step: 'clear', receipt: 'pw-clear' })
  v.time(145)
  await v.ok('crew', 'section-sign', { eventId: 'prev', sectionId: 'west', step: 'clean', receipt: 'pw-clean' })
  v.time(146)
  await v.ok('tech', 'section-sign', { eventId: 'prev', sectionId: 'west', step: 'isolate', receipt: 'pw-isolate' })
  v.time(147)
  await v.ok('examiner', 'section-sign', { eventId: 'prev', sectionId: 'west', step: 'inspect', receipt: 'pw-inspect' })
  v.time(148)
  await v.ok('crew', 'section-release', { eventId: 'prev', sectionId: 'west' })

  // Later west sign-off must NOT re-attribute the already registered east vehicles or audience.
  const nextEvent = (await v.request('/v1/events/next', 'crew')).data
  const eastView = nextEvent.sections.find((s: { sectionId: string }) => s.sectionId === 'east')
  assert.equal(eastView.gate.stage, 'open')
  assert.equal(eastView.fitout.stage, 'accepted')
  const board = (await v.request('/v1/sections', 'crew')).data
  const eastBooking = board.bindings.bookings.find((b: { bookingId: string }) => b.bookingId === 'n-east-direct')
  assert.equal(eastBooking.sectionId, 'east')
  assert.equal(eastBooking.boundTo.sectionId, 'east')
  assert.equal(eastBooking.boundTo.entryId, 'east-gate')
  assert.equal(eastBooking.predecessorSectionDelivered, true)
  const eastCorBooking = board.bindings.bookings.find((b: { bookingId: string }) => b.bookingId === 'n-east-cor')
  assert.equal(eastCorBooking.boundTo.corridorId, 'shared')
  assert.equal(eastCorBooking.state, 'inside')
  assert.equal(eastCorBooking.predecessorSectionDelivered, true)
  const westWaiting = board.bindings.bookings.find((b: { bookingId: string }) => b.bookingId === 'n-west-cor')
  // Its arrival was refused while west was occupied; the later west release does
  // not retroactively admit the vehicle or change its binding.
  assert.equal(westWaiting.state, 'reserved')
  assert.equal(westWaiting.sectionId, 'west')
  const eastTicket = board.bindings.tickets.find((t: { ticketId: string }) => t.ticketId === 'n-east-a')
  assert.equal(eastTicket.sectionId, 'east')
  assert.equal(eastTicket.state, 'inside')

  // West side now completes its own measurement and confirmation and admits its party,
  // reaching the whole-hall commitment of 120 inside.
  v.time(161)
  await v.commissionSection('next', 'west', 60, 300)
  await v.ok('examiner', 'section-channel-confirm', { eventId: 'next', sectionId: 'west', receipt: 'channel-west-ok' })
  v.time(167)
  await v.ok('gate', 'gate-open', { eventId: 'next', sectionId: 'west' })
  const scanWestA = await v.ok('gate', 'gate-scan', { ticketId: 'n-west-a', eventId: 'next', sectionId: 'west' })
  assert.equal(scanWestA.result.inside, 90)
  const scanWestB = await v.ok('gate', 'gate-scan', { ticketId: 'n-west-b', eventId: 'next', sectionId: 'west' })
  assert.equal(scanWestB.result.inside, 120)
  const gateQueue = (await v.request('/v1/gates/next', 'gate')).data
  assert.equal(gateQueue.counts.inside, 120)

  // Operational answer keys: next releasable area and blocked corridors are queryable.
  const finalBoard = (await v.request('/v1/operations', 'gate')).data.sectionBoard
  assert.deepEqual(finalBoard.blockedCorridors, [])
  assert.ok(finalBoard.corridors.some((c: { id: string; open: boolean }) => c.id === 'shared' && c.open === true))
  assert.ok(finalBoard.grants.some((g: { id: string; status: string }) => g.id === 'grant-east-door' && g.status === 'active'))

  // Restart preserves section/corridor/grant state and replays the original release result.
  await v.reopen()
  v.time(148)
  const replay = await v.command('crew', 'section-release',
    { eventId: 'prev', sectionId: 'east' }, { commandId: 'east-release-cmd' })
  assert.equal(replay.status, 200)
  assert.equal(replay.data.replayed, true)
  assert.equal(replay.data.result.stage, 'released')
  const corridorAfterRestart = (await v.request('/v1/corridors/shared', 'crew')).data.corridor
  assert.equal(corridorAfterRestart.stage, 'open')
  const grantsAfterRestart = (await v.request('/v1/grants', 'gate')).data.grants
  assert.ok(grantsAfterRestart.some((g: { id: string }) => g.id === 'grant-nec'))
})
