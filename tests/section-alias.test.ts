import assert from 'node:assert/strict'
import test from 'node:test'
import { ground, plan, freight } from './fixture.js'

// The existing milestone-01 fixture site has no section topology: partitions
// and corridors are registered at runtime and the extended handoff commands
// must route to the per-section flow without changing whole-hall records.
test('section flow works on the legacy fixture site via handoff sectionId and runtime corridor', async t => {
  const v = await ground(t)
  await v.ok('org', 'schedule', plan('prev', 100))
  await v.ok('org', 'schedule', plan('next', 125))

  // Runtime corridor connecting the two registered partitions.
  v.time(118)
  await v.ok('crew', 'corridor-register', { id: 'shared', name: 'Shared', sectionIds: ['east', 'west'] })

  // Section clearance for prev/east driven through the extended handoff commands.
  v.time(120)
  await v.ok('crew', 'handoff-start', { eventId: 'prev', sectionId: 'east' })
  v.time(121)
  await v.ok('yardman', 'handoff-sign', { eventId: 'prev', sectionId: 'east', step: 'clear', receipt: 'e-clear' })
  v.time(122)
  await v.ok('crew', 'handoff-sign', { eventId: 'prev', sectionId: 'east', step: 'clean', receipt: 'e-clean' })
  v.time(123)
  await v.ok('tech', 'handoff-sign', { eventId: 'prev', sectionId: 'east', step: 'isolate', receipt: 'e-isolate' })
  v.time(124)
  await v.ok('examiner', 'handoff-sign', { eventId: 'prev', sectionId: 'east', step: 'inspect', receipt: 'e-inspect' })
  await v.ok('examiner', 'corridor-inspect', { corridorId: 'shared', receipt: 'c-check' })
  v.time(125)
  await v.ok('crew', 'corridor-open', { corridorId: 'shared' })
  const released = await v.ok('crew', 'handoff-release', { eventId: 'prev', sectionId: 'east' })
  assert.equal(released.result.stage, 'released')
  assert.equal(released.result.eventId, 'prev')
  assert.equal(released.result.sectionId, 'east')

  // The event-level whole-hall handoff is still untouched (legacy mode preserved).
  const prevEvent = (await v.request('/v1/events/prev', 'crew')).data
  assert.equal(prevEvent.handoff.stage, 'waiting')
  assert.equal(prevEvent.sections[0].sectionId, 'east')
  assert.equal(prevEvent.sections[0].flow.stage, 'released')

  // A corridor-routed east booking for the next event arrives now that east is delivered.
  await v.ok('org', 'dock-reserve', {
    ...freight('truck', 'next', 125, 130),
    sectionId: 'east',
    route: { via: 'corridor', corridorId: 'shared' },
  })
  await v.ok('yardman', 'dock-arrive', { bookingId: 'truck', vehicle: 'truck' })

  const board = (await v.request('/v1/sections', 'crew')).data
  const binding = board.bindings.bookings.find((b: { bookingId: string }) => b.bookingId === 'truck')
  assert.equal(binding.sectionId, 'east')
  assert.equal(binding.state, 'inside')
  assert.equal(binding.boundTo.corridorId, 'shared')
  assert.deepEqual(board.corridors.map((c: { id: string }) => c.id), ['shared'])
  assert.deepEqual(board.blockedCorridors, [])

  const corridor = (await v.request('/v1/corridors/shared', 'crew')).data
  assert.deepEqual(corridor.corridor.sectionIds, ['east', 'west'])
  assert.equal(corridor.corridor.open, true)
  assert.ok(corridor.affected.sides.length === 2)

  const operations = (await v.request('/v1/operations', 'crew')).data
  assert.ok(operations.sectionBoard)
  assert.equal(operations.sectionBoard.sections[0].sectionId, 'east')
})

test('unknown section on a topology-less site is still accepted as a runtime partition', async t => {
  const v = await ground(t)
  await v.ok('org', 'schedule', plan('solo', 100))
  v.time(100)
  await v.ok('org', 'section-register', {
    id: 'solo-north', eventId: 'solo', zoneId: 'hall', sectionId: 'north',
    purpose: 'setup', start: 100, end: 110,
  })
  const detail = (await v.request('/v1/sections/solo-north', 'crew')).data
  assert.equal(detail.section.sectionId, 'north')
  assert.equal(detail.section.stage, 'registered')
  await v.denied('SECTION_EXISTS', 'org', 'section-register', {
    id: 'solo-north', eventId: 'solo', zoneId: 'hall', sectionId: 'north',
    purpose: 'setup', start: 100, end: 110,
  })
})
