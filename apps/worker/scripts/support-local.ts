import { dispatchGoogleOperation } from '@tulipfarm/google-workspace/operation-provider';
import {
  fulfillSupport,
  type Approval,
  type Effect,
  type Refund,
  type Sent,
  type SupportPort,
} from '../src/support-fulfillment.ts';

export function sandbox(request = 'receipt', tenant = 'sandbox') {
  const inbound = {
    tenant,
    event: 'inbound-1',
    caseId: 'case-1',
    customer: 'customer-1',
    thread: 'thread-1',
    policy: 'billing-v3',
    request,
  };
  const charge = { charge: 'charge-1', cents: 2500, currency: 'USD' };
  const claims = new Set<string>();
  let needsRepair = false;
  const history: unknown[] = [];
  function commit(effect: Effect) {
    state.effects.push(effect);
    history.push({ effect });
    if (state.lose.has(effect)) {
      history.push({ lost: effect });
      throw new Error('Acknowledgment lost');
    }
  }
  const state = {
    get providers(): SupportPort {
      return port;
    },
    ticket: {
      'event-ref': inbound.event,
      'case-ref': inbound.caseId,
      requester: inbound.customer,
      'thread-ref': inbound.thread,
      'policy-ref': inbound.policy,
      'request-kind': request,
      'fulfillment-enabled': true,
      'refund-required': request === 'refund',
      route: request === 'refund' ? 'approval' : 'routine',
      'charge-ref': charge.charge,
      'refund-minor-units': charge.cents,
      'refund-currency': charge.currency,
      source: 'inbound',
      owner: 'support-01',
    },
    case: { ...inbound, id: 'case-1', operation: '', status: 'open' },
    enabled: false,
    canResolve: true,
    payment: 'ready' as 'ready' | 'failed',
    ledger: [] as Refund[],
    outbox: [] as Sent[],
    effects: [] as Effect[],
    lose: new Set<Effect>(),
    approval: null as Approval | null,
    history,
    afterSend: (): void => {},
    approve(actor: string, cents = 2500) {
      state.approval = { ...inbound, ...charge, cents, actor, status: 'approved', id: 'approval-1' };
      history.push({ decision: state.approval });
    },
    confirmAbsent() {
      if (state.payment === 'ready' && !state.ledger.length) {
        needsRepair = false;
        history.push({ actor: 'finance-01', priorEffect: 'absent' });
      }
    },
    run() {
      return fulfillSupport(inbound.tenant, state.ticket, port);
    },
  };
  const port: SupportPort = {
    get enabled() {
      return state.enabled;
    },
    async investigate() {
      if (state.payment === 'failed') needsRepair = true;
      return {
        inbound,
        charge,
        receipt: 'R-100',
        messageId: '<request@example.invalid>',
        address: 'customer-1@example.invalid',
        finance: 'finance-01',
        access: 'access-01',
        canResolve: state.canResolve,
        canReply: true,
        canRefund: true,
        approval: state.approval,
        payment: needsRepair ? 'unknown' : state.payment,
      };
    },
    async read() {
      const snapshot = structuredClone({ current: state.case, refunds: state.ledger, sent: state.outbox });
      history.push({ readback: snapshot });
      return snapshot;
    },
    async claim(id) {
      if (claims.has(id)) return false;
      claims.add(id);
      return true;
    },
    async postRefund(operation, approval) {
      if (approval !== state.approval || needsRepair || state.payment !== 'ready') throw new Error('Blocked');
      state.ledger.push({ ...inbound, ...charge, approval: approval.id, operation, status: 'posted', id: 'ledger-1' });
      commit('refund');
    },
    async resolve(operation) {
      if (!state.canResolve || state.case.status !== 'open') throw new Error('Blocked');
      state.case = { ...state.case, operation, status: 'resolved' };
      commit('resolve');
    },
    async reply(operation, message) {
      await dispatchGoogleOperation({
        operation: message,
        accessToken: 'local-only',
        fetcher: async (_, init) => {
          const { raw, threadId } = JSON.parse(String(init?.body));
          const mime = Buffer.from(raw, 'base64url').toString();
          const to = /^To: (.+)$/m.exec(mime)?.[1];
          const inReplyTo = /^In-Reply-To: (.+)$/m.exec(mime)?.[1];
          if (!to || !inReplyTo) throw new Error('Not a reply');
          const body = Buffer.from(mime.split('\r\n\r\n')[1]!, 'base64').toString();
          state.outbox.push({
            ...inbound,
            id: 'sent-1',
            operation,
            thread: threadId,
            to,
            inReplyTo,
            body,
            status: 'sent',
          });
          state.afterSend();
          commit('send');
          return Response.json({ id: 'sent-1', threadId });
        },
      });
    },
    async record(ticket, outcome) {
      history.push({ ticket, actor: 'support-desk-assistant', outcome });
    },
  };
  return state;
}

if (import.meta.main) {
  for (const scenario of ['routine', 'missing-permission', 'refund-approval', 'payment-failure']) {
    const request = scenario === 'refund-approval' || scenario === 'payment-failure' ? 'refund' : 'receipt';
    const local = sandbox(request);
    local.enabled = true;
    local.lose.add('send');
    if (scenario === 'missing-permission') {
      local.canResolve = false;
      await local.run();
      local.canResolve = true;
    }
    if (request === 'refund') {
      if (scenario === 'refund-approval') await local.run();
      local.approve('finance-01');
      if (scenario === 'payment-failure') {
        local.payment = 'failed';
        await local.run();
        local.payment = 'ready';
        local.confirmAbsent();
      }
      local.lose.add('refund');
    }
    const result = await local.run();
    console.log(JSON.stringify({ scenario, history: local.history, result }));
    if (result.status !== 'verified') process.exitCode = 1;
  }
}
