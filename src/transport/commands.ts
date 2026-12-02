import { BusinessError, identifier, quantity, requireCondition } from '../domain.js'
import { Bookings } from '../planning/bookings.js'
import { TurnoverDesk } from '../turnover/desk.js'
import { CommissioningDesk } from '../turnover/commissioning.js'
import { DockDesk } from '../operations/dock-desk.js'
import { AdmissionDesk } from '../visitors/admission-desk.js'
import { ControlBoard } from '../operations/control-board.js'
import { steps } from '../turnover/handoff.js'
import { type Action, VenueState } from '../service-state.js'
import { SectionDesk, type SectionClearInput } from '../sections/desk.js'
import {
  corridorRegisterInput, eventProposal, fields, fitoutReport, freightInput, grantInput,
  integer, known, optionalSectionId, optionalString, sectionRegisterInput, string, ticketInput,
} from './input.js'

type Handler = (action: Action, raw: unknown) => unknown

export interface IncomingAction {
  body: unknown
  actor: Action['actor']
  minute: number
}

function boolField(object: Record<string, unknown>, ...keys: string[]): boolean {
  for (const key of keys) {
    const value = object[key]
    if (value !== undefined) {
      requireCondition(typeof value === 'boolean', 'INVALID_BODY', key + ' must be a boolean')
      return value
    }
  }
  return true
}

function idField(object: Record<string, unknown>, ...keys: string[]): string {
  return optionalString(object, ...keys) as string
}

export class CommandRouter {
  private readonly commands: ReadonlyMap<string, Handler>
  readonly board: ControlBoard

  constructor(state: VenueState) {
    const agenda = new Bookings(state)
    const turnover = new TurnoverDesk(state)
    const freight = new DockDesk(state)
    const fitout = new CommissioningDesk(state)
    const admissions = new AdmissionDesk(state)
    const sections = new SectionDesk(state)
    const board = this.board = new ControlBoard(state)
    const map = new Map<string, Handler>()
    const register = (names: readonly string[], handler: Handler) => {
      for (const name of names) map.set(name, handler)
    }

    register(['schedule'], (action, raw) => agenda.schedule(action, eventProposal(raw)))
    register(['revise'], (action, raw) => {
      const data = known(fields(raw), ['proposal', 'revision', 'reason'])
      return agenda.revise(action, eventProposal(data.proposal), integer(data, 'revision'), string(data, 'reason'))
    })
    register(['cancel'], (action, raw) => {
      const data = known(fields(raw), ['eventId', 'revision', 'reason'])
      return agenda.cancel(action, string(data, 'eventId'), integer(data, 'revision'), string(data, 'reason'))
    })
    register(['close-zone'], (action, raw) => {
      const data = known(fields(raw), ['id', 'zoneId', 'start', 'end', 'reason'])
      return agenda.closeZone(action, {
        id: string(data, 'id'), zoneId: string(data, 'zoneId'),
        start: integer(data, 'start'), end: integer(data, 'end'), reason: string(data, 'reason'),
      })
    })

    /* Whole-hall handoff, optionally scoped to a partition. */
    register(['handoff-start', 'section-handoff-start'], (action, raw) => {
      const data = known(fields(raw), ['eventId', 'sectionId', 'section', 'partitionId'])
      const sectionId = optionalSectionId(data)
      if (sectionId) return sections.start(action, string(data, 'eventId'), sectionId)
      return turnover.start(action, string(data, 'eventId'))
    })
    register(['handoff-sign', 'section-handoff-sign'], (action, raw) => {
      const data = known(fields(raw), ['eventId', 'step', 'receipt', 'sectionId', 'section', 'partitionId', 'result', 'note'])
      const sectionId = optionalSectionId(data)
      if (sectionId) {
        return sections.sign(action, string(data, 'eventId'), sectionId, string(data, 'step'),
          string(data, 'receipt'), data.result === undefined ? undefined : string(data, 'result'),
          data.note === undefined ? undefined : string(data, 'note'))
      }
      return turnover.sign(action, string(data, 'eventId'), optionStep(data), string(data, 'receipt'))
    })
    register(['handoff-block', 'section-handoff-block'], (action, raw) => {
      const data = known(fields(raw), ['eventId', 'obstructionId', 'description', 'sectionId', 'section', 'partitionId'])
      const sectionId = optionalSectionId(data)
      if (sectionId) {
        return sections.block(action, string(data, 'eventId'), sectionId,
          string(data, 'obstructionId'), string(data, 'description'))
      }
      return turnover.block(action, string(data, 'eventId'), string(data, 'obstructionId'), string(data, 'description'))
    })
    register(['handoff-resolve', 'section-handoff-resolve'], (action, raw) => {
      const data = known(fields(raw), ['eventId', 'obstructionId', 'sectionId', 'section', 'partitionId'])
      const sectionId = optionalSectionId(data)
      if (sectionId) {
        return sections.resolve(action, string(data, 'eventId'), sectionId, string(data, 'obstructionId'))
      }
      return turnover.resolve(action, string(data, 'eventId'), string(data, 'obstructionId'))
    })
    register(['handoff-release', 'section-handoff-release'], (action, raw) => {
      const data = known(fields(raw), ['eventId', 'sectionId', 'section', 'partitionId'])
      const sectionId = optionalSectionId(data)
      if (sectionId) return sections.release(action, string(data, 'eventId'), sectionId)
      return turnover.complete(action, string(data, 'eventId'))
    })

    /* Partition registration and per-section clearance / delivery. */
    register(['section-register', 'partition-register', 'section-use', 'register-section',
      'section-create', 'partition-use', 'section-plan', 'partition-plan', 'area-register', 'area-use'],
      (action, raw) => sections.register(action, sectionRegisterInput(raw)))
    register(['section-start', 'partition-start', 'section-clear-start', 'area-start'], (action, raw) => {
      const data = known(fields(raw), ['eventId', 'sectionId', 'section', 'partitionId', 'areaId'])
      return sections.start(action, string(data, 'eventId'), optionalSectionId(data) ?? string(data, 'sectionId'))
    })
    register(['section-sign', 'section-check', 'section-sign-off', 'partition-sign', 'area-sign'], (action, raw) => {
      const data = known(fields(raw), ['eventId', 'sectionId', 'section', 'partitionId', 'areaId', 'step', 'receipt', 'result', 'note'])
      return sections.sign(action, string(data, 'eventId'), optionalSectionId(data) as string,
        string(data, 'step'), string(data, 'receipt'),
        data.result === undefined ? undefined : string(data, 'result'),
        data.note === undefined ? undefined : string(data, 'note'))
    })
    register(['section-clear', 'section-clear-result', 'section-mark-cleared', 'section-clearance',
      'partition-clear', 'area-clear'], (action, raw) => {
      const data = known(fields(raw), ['eventId', 'sectionId', 'section', 'partitionId', 'receipt',
        'clear', 'passed', 'pass', 'result', 'note', 'description'])
      const input: SectionClearInput = {
        eventId: string(data, 'eventId'),
        sectionId: optionalSectionId(data) as string,
        receipt: string(data, 'receipt'),
        clear: data.clear === undefined ? undefined : boolField(data, 'clear'),
        passed: data.passed === undefined && data.pass === undefined
          ? (data.result === undefined ? undefined : data.result === 'pass' || data.result === 'clear')
          : boolField(data, 'passed', 'pass'),
        result: data.result === undefined ? undefined : string(data, 'result'),
        note: data.note === undefined && data.description === undefined
          ? undefined : data.note !== undefined ? string(data, 'note') : string(data, 'description'),
      }
      return sections.clearResult(action, input)
    })
    register(['section-block', 'section-obstruct', 'partition-block', 'area-block'], (action, raw) => {
      const data = known(fields(raw), ['eventId', 'sectionId', 'section', 'partitionId', 'areaId', 'obstructionId', 'description'])
      return sections.block(action, string(data, 'eventId'), optionalSectionId(data) as string,
        string(data, 'obstructionId'), string(data, 'description'))
    })
    register(['section-resolve', 'section-obstruction-resolve', 'partition-resolve', 'area-resolve'], (action, raw) => {
      const data = known(fields(raw), ['eventId', 'sectionId', 'section', 'partitionId', 'areaId', 'obstructionId'])
      return sections.resolve(action, string(data, 'eventId'), optionalSectionId(data) as string,
        string(data, 'obstructionId'))
    })
    register(['section-release', 'section-deliver', 'partition-release', 'section-delivery',
      'section-handover', 'partition-deliver', 'area-release', 'area-deliver'], (action, raw) => {
      const data = known(fields(raw), ['eventId', 'sectionId', 'section', 'partitionId', 'areaId'])
      return sections.release(action, string(data, 'eventId'), optionalSectionId(data) as string)
    })
    register(['section-channel-confirm', 'channel-confirm', 'passage-confirm', 'corridor-confirm',
      'section-route-confirm', 'channel-check', 'area-channel-confirm'], (action, raw) => {
      const data = known(fields(raw), ['eventId', 'sectionId', 'section', 'partitionId', 'areaId', 'receipt',
        'corridorId', 'corridor', 'note'])
      return sections.channelConfirm(action, {
        eventId: string(data, 'eventId'),
        sectionId: optionalSectionId(data) as string,
        receipt: string(data, 'receipt'),
        corridorId: optionalString(data, 'corridorId', 'corridor'),
      })
    })

    /* Shared corridors. */
    register(['corridor-register', 'corridor-create', 'passage-register', 'corridor-add', 'aisle-register'],
      (action, raw) => sections.registerCorridor(action, corridorRegisterInput(raw)))
    register(['corridor-inspect', 'corridor-check', 'corridor-inspection', 'passage-inspect',
      'corridor-pass-check', 'aisle-inspect', 'aisle-check', 'passage-check'], (action, raw) => {
      const data = known(fields(raw), ['corridorId', 'corridor', 'passageId', 'aisleId', 'id', 'receipt',
        'passed', 'pass', 'clear', 'result', 'note'])
      const corridorId = idField(data, 'corridorId', 'corridor', 'passageId', 'aisleId', 'id')
      const passed = data.passed === undefined && data.pass === undefined && data.clear === undefined
        ? (data.result === undefined ? true : string(data, 'result') === 'pass' || string(data, 'result') === 'clear')
        : boolField(data, 'passed', 'pass', 'clear')
      return sections.inspectCorridor(action, corridorId, string(data, 'receipt'), passed,
        data.note === undefined ? undefined : string(data, 'note'))
    })
    register(['corridor-block', 'corridor-obstruct', 'passage-block', 'corridor-raise', 'aisle-block'], (action, raw) => {
      const data = known(fields(raw), ['corridorId', 'corridor', 'passageId', 'aisleId', 'id', 'obstructionId', 'description'])
      return sections.blockCorridor(action, idField(data, 'corridorId', 'corridor', 'passageId', 'aisleId', 'id'),
        string(data, 'obstructionId'), string(data, 'description'))
    })
    register(['corridor-resolve', 'corridor-obstruction-resolve', 'passage-resolve', 'aisle-resolve'], (action, raw) => {
      const data = known(fields(raw), ['corridorId', 'corridor', 'passageId', 'aisleId', 'id', 'obstructionId'])
      return sections.resolveCorridor(action, idField(data, 'corridorId', 'corridor', 'passageId', 'aisleId', 'id'),
        string(data, 'obstructionId'))
    })
    register(['corridor-open', 'corridor-release', 'corridor-pass', 'passage-open', 'passage-release',
      'corridor-reopen', 'corridor-open-pass', 'aisle-open', 'aisle-release'], (action, raw) => {
      const data = known(fields(raw), ['corridorId', 'corridor', 'passageId', 'aisleId', 'id'])
      return sections.openCorridor(action, idField(data, 'corridorId', 'corridor', 'passageId', 'aisleId', 'id'))
    })
    register(['corridor-close', 'passage-close', 'aisle-close'], (action, raw) => {
      const data = known(fields(raw), ['corridorId', 'corridor', 'passageId', 'aisleId', 'id'])
      return sections.closeCorridor(action, idField(data, 'corridorId', 'corridor', 'passageId', 'aisleId', 'id'))
    })

    /* Time-sliced credentials. */
    register(['access-grant', 'pass-issue', 'grant-access', 'credential-issue', 'access-issue',
      'pass-grant', 'grant-pass', 'door-grant', 'issue-pass', 'issue-access',
      'credential-grant', 'permit-issue', 'access-pass'],
      (action, raw) => sections.issueGrant(action, grantInput(raw)))
    register(['access-revoke', 'grant-revoke', 'pass-revoke', 'credential-revoke', 'grant-cancel',
      'permit-revoke'],
      (action, raw) => {
        const data = known(fields(raw), ['id', 'grantId'])
        return sections.revokeGrant(action, idField(data, 'id', 'grantId'))
      })

    /* Commissioning, optionally per section (also exposed under section-* names). */
    const fitoutStart: Handler = (action, raw) => {
      const data = known(fields(raw), ['eventId', 'sectionId', 'section', 'partitionId'])
      return fitout.start(action, string(data, 'eventId'), optionalSectionId(data))
    }
    const fitoutMeasure: Handler = (action, raw) => {
      const data = known(fields(raw), ['eventId', 'report', 'sectionId', 'section', 'partitionId'])
      return fitout.measure(action, string(data, 'eventId'), fitoutReport(data.report), optionalSectionId(data))
    }
    const fitoutAccept: Handler = (action, raw) => {
      const data = known(fields(raw), ['eventId', 'sectionId', 'section', 'partitionId'])
      return fitout.accept(action, string(data, 'eventId'), optionalSectionId(data))
    }
    register(['fitout-start', 'section-fitout-start'], fitoutStart)
    register(['fitout-measure', 'section-fitout-measure'], fitoutMeasure)
    register(['fitout-accept', 'section-fitout-accept'], fitoutAccept)

    /* Freight. */
    register(['dock-reserve'], (action, raw) => freight.reserve(action, freightInput(raw)))
    register(['dock-withdraw'], (action, raw) => {
      const data = known(fields(raw), ['bookingId', 'id', 'reason'])
      return freight.withdraw(action, idField(data, 'bookingId', 'id'), string(data, 'reason'))
    })
    register(['dock-arrive'], (action, raw) => {
      const data = known(fields(raw), ['bookingId', 'id', 'vehicle'])
      return freight.arrive(action, idField(data, 'bookingId', 'id'), string(data, 'vehicle'))
    })
    register(['dock-depart'], (action, raw) => {
      const data = known(fields(raw), ['bookingId', 'id', 'dockId'])
      return freight.depart(action, idField(data, 'bookingId', 'id'), string(data, 'dockId'))
    })
    register(['dock-expire'], (action, raw) => {
      known(fields(raw), [])
      return freight.expire(action)
    })

    /* Tickets and gates, with optional section binding. */
    register(['ticket-issue'], (action, raw) => admissions.issue(action, ticketInput(raw)))
    register(['ticket-void'], (action, raw) => {
      const data = known(fields(raw), ['ticketId', 'id', 'reason'])
      return admissions.void(action, idField(data, 'ticketId', 'id'), string(data, 'reason'))
    })
    const gateOpen: Handler = (action, raw) => {
      const data = known(fields(raw), ['eventId', 'sectionId', 'section', 'partitionId', 'grantId', 'credentialId'])
      const grantId = optionalString(data, 'grantId', 'credentialId')
      return admissions.open(action, string(data, 'eventId'), optionalSectionId(data), grantId)
    }
    const gateClose: Handler = (action, raw) => {
      const data = known(fields(raw), ['eventId', 'sectionId', 'section', 'partitionId'])
      return admissions.close(action, string(data, 'eventId'), optionalSectionId(data))
    }
    const gateHold: Handler = (action, raw) => {
      const data = known(fields(raw), ['eventId', 'holdId', 'id', 'reason', 'sectionId', 'section', 'partitionId'])
      return admissions.hold(action, string(data, 'eventId'), idField(data, 'holdId', 'id'),
        string(data, 'reason'), optionalSectionId(data))
    }
    const gateLift: Handler = (action, raw) => {
      const data = known(fields(raw), ['eventId', 'holdId', 'id', 'sectionId', 'section', 'partitionId'])
      return admissions.lift(action, string(data, 'eventId'), idField(data, 'holdId', 'id'),
        optionalSectionId(data))
    }
    const gateScan: Handler = (action, raw) => {
      const data = known(fields(raw), ['ticketId', 'id', 'eventId', 'sectionId', 'section', 'partitionId'])
      return admissions.scan(action, idField(data, 'ticketId', 'id'),
        string(data, 'eventId'), optionalSectionId(data))
    }
    const gateExit: Handler = (action, raw) => {
      const data = known(fields(raw), ['ticketId', 'id', 'eventId'])
      return admissions.exit(action, idField(data, 'ticketId', 'id'), string(data, 'eventId'))
    }
    register(['gate-open', 'section-gate-open', 'door-open'], gateOpen)
    register(['gate-close', 'section-gate-close', 'door-close'], gateClose)
    register(['gate-hold', 'section-gate-hold'], gateHold)
    register(['gate-lift', 'section-gate-lift'], gateLift)
    register(['gate-scan', 'section-gate-scan'], gateScan)
    register(['gate-exit', 'section-gate-exit'], gateExit)

    register(['notice-acknowledge'], (action, raw) => {
      const data = known(fields(raw), ['deliveryId', 'id'])
      return board.acknowledge(action, idField(data, 'deliveryId', 'id'))
    })

    this.commands = map
  }

  dispatch(incoming: IncomingAction) {
    const body = known(fields(incoming.body), ['commandId', 'expectedVersion', 'type', 'data'])
    const type = string(body, 'type')
    const commandId = identifier(string(body, 'commandId'))
    const expectedVersion = body.expectedVersion === undefined ? undefined
      : quantity(integer(body, 'expectedVersion'), 'expectedVersion', 0, Number.MAX_SAFE_INTEGER)
    const handler = this.commands.get(type)
    if (!handler) throw new BusinessError('UNKNOWN_COMMAND', 'Command is not supported')
    requireCondition(body.data !== undefined, 'INVALID_BODY', 'data is required')
    return handler({ actor: incoming.actor, envelope: { commandId, expectedVersion }, minute: incoming.minute }, body.data)
  }
}

function optionStep(data: Record<string, unknown>): typeof steps[number] {
  const value = string(data, 'step')
  const parsed = steps.find(item => item === value)
  requireCondition(parsed !== undefined, 'INVALID_BODY', 'step must be one of: ' + steps.join(', '))
  return parsed
}
