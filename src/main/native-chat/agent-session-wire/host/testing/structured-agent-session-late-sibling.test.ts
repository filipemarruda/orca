import { agentJournalSubmissionKey } from '../../../../../shared/agent-session/journal/agent-session-journal-item-key'
import { readTestJournalSnapshot } from '../../../agent-session-journal/journal-observation.test-support'
import { expect, it } from 'vitest'
import type {
  AutomaticSwitchAdapter,
  AutomaticSwitchProvider
} from '../../../../providers/accounts/automatic-switch-adapter'
import {
  HOST_TEST_NOW as NOW,
  HOST_TEST_SESSION as SESSION,
  hostTestAttachParams,
  hostTestOperationId
} from './structured-agent-session-host-test-data.test-fixture'
import {
  createQueuedMessageTestRig,
  QUEUED_RIG_CALLER
} from './structured-agent-session-queued-message-rig.test-fixture'
import { eventually } from './structured-agent-session-queued-message-rig-provider.test-fixture'
import { appendUsageLimitedTurn } from './structured-agent-session-usage-limited-turn.test-fixture'

const RESET = NOW + 60 * 60_000

const claudeHome = (id: string) => ({
  variable: 'CLAUDE_CONFIG_DIR' as const,
  path: `/tmp/orca-bchat-${id}`
})

it.each([
  'good-first',
  'broken-first',
  'during',
  'after',
  'restart',
  'return',
  'retarget',
  'manual'
] as const)('checks only a newly limited sibling on the current account (%s)', async (mode) => {
  const source = mode === 'return' ? 'account-b' : 'account-a'
  let target = source
  let floor = NOW - 1
  let enabled = false
  const good = mode === 'broken-first' ? 'session-second' : SESSION
  const broken = good === SESSION ? 'session-second' : SESSION
  const checks: string[] = []
  const flight = Promise.withResolvers<void>()
  const checking = Promise.withResolvers<void>()
  const adapter: AutomaticSwitchAdapter = {
    provider: 'claude',
    label: 'Claude',
    after: () => floor,
    idle: () => true,
    stateKey: () => '',
    historyTarget: () => target,
    switch: async ({ cuts }) =>
      mode === 'during' && target === source
        ? { reasons: [], deferred: cuts, settled: flight.promise }
        : undefined,
    canFollow: async (entry, current) => {
      checks.push(entry.id + target)
      if (mode === 'retarget' && target === 'account-b') {
        checking.resolve()
        await flight.promise
      }
      return current() && entry.id === good
    }
  }
  const rig = await createQueuedMessageTestRig({
    agent: 'claude',
    restartable: true,
    attach: { accountHome: claudeHome(source) },
    acquiredAccountHome: () => claudeHome(target),
    accountKey: () => target,
    hostDeps: { launchAccountHome: async () => claudeHome(target) },
    now: () => NOW + 10,
    usageLimitAutoContinue: {
      isEnabled: () => true,
      isAccountSwitchingEnabled: () => enabled,
      isAutomaticAccountSwitchingOn: () => true,
      isWorkspaceAsleep: () => false,
      subscribe: () => () => {},
      accountWitness: () => target,
      usableStartAccount: () => ({ label: target }),
      automaticSwitchAdapters: new Map<AutomaticSwitchProvider, AutomaticSwitchAdapter>([
        ['claude', adapter]
      ])
    }
  })
  try {
    const { host, store } = rig
    const ids = mode === 'after' ? [SESSION] : [SESSION, 'session-second']
    if (mode !== 'after') {
      await host.attach(
        QUEUED_RIG_CALLER,
        hostTestAttachParams(null, {
          provider: 'claude',
          agent: 'claude',
          providerHandle: { kind: 'claude', sessionId: 'second-thread', leafUuid: null },
          accountHome: claudeHome(source),
          envelope: {
            sessionId: 'session-second',
            clientOperationId: hostTestOperationId(),
            expectedRuntimeFence: null,
            payloadFingerprint: ''
          }
        })
      )
    }
    for (const id of ids) {
      await host.setSessionTabVisibility(id, true)
      await eventually(() => expect(store.getRecord(id)?.launchedAccount?.accountId).toBe(source))
    }
    if (mode !== 'during') {
      target = source === 'account-a' ? 'account-b' : 'account-a'
    }
    let userItemId: string | undefined
    if (mode === 'after') {
      const sent = rig.send('Stay on the original account')
      expect(await sent.result).toMatchObject({ ok: true })
      await eventually(() => expect(rig.dispatch.mock.calls).toHaveLength(1))
      await rig.settleAccepted(sent.id, '1')
      await eventually(async () =>
        expect((await rig.submission(sent.id))?.dispatchState).toBe('accepted')
      )
      userItemId = agentJournalSubmissionKey(sent.id)
      expect(store.getRecord(SESSION)?.launchedAccount?.accountId).toBe(source)
    }
    for (const id of ids) {
      await appendUsageLimitedTurn((await host.conversation(id)).journal, {
        resetsAt: RESET,
        ...(userItemId && id === SESSION ? { userItemId, name: 'turn-1' } : {}),
        fence: store.getRecord(id)!.lease.runtimeFence
      })
    }
    if (mode === 'manual') {
      floor = NOW
    }
    if (mode === 'restart') {
      await rig.restartHostProcess()
    }
    enabled = true
    await rig.host.usageLimitContinue.tick()
    if (mode === 'manual') {
      floor = NOW + 1
      await rig.host.usageLimitContinue.tick()
      expect(checks).toEqual([])
      expect(rig.dispatch.mock.calls).toHaveLength(0)
      return
    }
    if (mode === 'during') {
      target = 'account-b'
      flight.resolve()
    }
    if (mode === 'retarget') {
      await checking.promise
      target = 'account-c'
      flight.resolve()
    }
    await eventually(() => {
      if (rig.host.collaboratorsForTests().sessions.get(good)?.child?.phase === 'starting') {
        rig.proveOpen()
      }
      expect(rig.dispatch.mock.calls.map(([call]) => call.sessionId)).toEqual(
        mode === 'after' ? [SESSION, good] : [good]
      )
    })
    await rig.host.usageLimitContinue.tick()
    if (mode === 'after') {
      expect(checks).toEqual([good + target])
      expect(store.getRecord(good)?.launchedAccount?.accountId).toBe(target)
      return
    }
    expect(checks.filter((x) => x.endsWith(target)).sort()).toEqual(
      [good + target, broken + target].sort()
    )
    expect(store.getRecord(good)?.launchedAccount?.accountId).toBe(target)
    const snapshot = await readTestJournalSnapshot((await rig.host.conversation(broken)).journal)
    expect(
      snapshot.items.filter(({ body }) => body.kind === 'status' && body.tone === 'notice')
    ).toHaveLength(1)
  } finally {
    flight.resolve()
    await rig.dispose()
  }
})
