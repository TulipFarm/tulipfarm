import { isDeepStrictEqual } from 'node:util';
import type { GoogleOperation } from '@tulipfarm/google-workspace/operation-contracts';

type Binding = {
  tenant: string;
  event: string;
  caseId: string;
  customer: string;
  thread: string;
  policy: string;
  request: string;
};
export type Ticket = Binding & { source: string; owner: string };
export type Charge = { charge: string; cents: number; currency: string };
export type Approval = Binding & Charge & { actor: string; id: string; status: string };
export type Effect = 'refund' | 'resolve' | 'send';
export type RecordProof = Binding & { id: string; operation: string; status: string };
export type Refund = RecordProof & Charge & { approval: string };
export type Sent = RecordProof & { to: string; body: string; inReplyTo: string };
export type Investigation = {
  inbound: Binding;
  address: string;
  messageId: string;
  receipt: string;
  charge: Charge;
  finance: string;
  access: string;
  canResolve: boolean;
  canReply: boolean;
  canRefund: boolean;
  approval: Approval | null;
  payment: 'ready' | 'failed' | 'unknown';
};
type Outcome =
  | { status: 'disabled' }
  | { status: 'blocked' | 'waiting'; recipient: string; nextAction: string; deadlineSeconds: number }
  | { status: 'verified'; caseRecord: string; sentRecord: string; refundRecord?: string };
export type SupportPort = {
  enabled: boolean;
  investigate(ticket: Ticket): Promise<Investigation>;
  read(binding: Binding): Promise<{ current: RecordProof; refunds: Refund[]; sent: Sent[] }>;
  claim(operation: string, charge?: Charge): Promise<boolean | 'limit'>;
  refundAbsent?(operation: string): Promise<boolean>;
  reconcileRefund?(operation: string, receipt: Refund | undefined, absent: boolean): Promise<boolean>;
  postRefund(operation: string, approval: Approval): Promise<void>;
  resolve(operation: string, binding: Binding): Promise<void>;
  reply(operation: string, message: Extract<GoogleOperation, { kind: 'gmail.messages.send' }>): Promise<void>;
  record(ticket: Ticket, outcome: Outcome): Promise<void>;
};

function matches(record: RecordProof, expected: Partial<Sent & Refund>) {
  return !!record.id.trim() && Object.entries(expected).every(([key, value]) => Reflect.get(record, key) === value);
}

export async function fulfillSupport(
  tenant: string,
  row: Readonly<Record<string, unknown>>,
  port: SupportPort,
): Promise<Outcome> {
  if (port.enabled !== true || row.source !== 'inbound' || row['fulfillment-enabled'] !== true)
    return { status: 'disabled' };
  const text = (key: string) => (typeof row[key] === 'string' ? row[key] : '');
  const owner = text('owner');
  const binding = {
    tenant,
    event: text('event-ref'),
    caseId: text('case-ref'),
    customer: text('requester'),
    thread: text('thread-ref'),
    policy: text('policy-ref'),
    request: text('request-kind'),
  };
  const ticket = { ...binding, owner, source: row.source };
  const hold = (recipient: string, nextAction: string, status: 'blocked' | 'waiting' = 'blocked'): Outcome => ({
    status,
    recipient,
    nextAction,
    deadlineSeconds: 300,
  });
  const reconcile = () =>
    hold(owner, 'Reconcile the case, payment and sent history before continuing. Do not repeat dispatch.');
  const run = async (): Promise<Outcome> => {
    const info = await port.investigate(ticket);
    const refund = binding.request === 'refund';
    if (
      row['refund-required'] !== refund ||
      (refund ? row.route !== 'approval' : row.route !== 'routine') ||
      !isDeepStrictEqual(info.inbound, binding) ||
      !Object.values(binding).every(v => v.trim()) ||
      !owner.trim() ||
      (!refund && binding.request !== 'receipt') ||
      !info.receipt.trim() ||
      !info.address.trim() ||
      !info.messageId.trim() ||
      !info.finance.trim() ||
      !info.access.trim()
    )
      return reconcile();
    if (info.canResolve !== true || info.canReply !== true || (refund && info.canRefund !== true))
      return hold(info.access, `Restore required rights for ${binding.caseId}`);
    const operation = (effect: Effect) => JSON.stringify([binding.tenant, binding.event, effect]);
    const { charge, cents, currency } = info.charge;
    if (
      !charge.trim() ||
      !Number.isSafeInteger(cents) ||
      cents <= 0 ||
      currency !== 'USD' ||
      (refund &&
        (row['charge-ref'] !== charge ||
          row['refund-currency'] !== currency ||
          String(row['refund-minor-units']) !== String(cents)))
    )
      return reconcile();
    const amount = `${currency} ${(cents / 100).toFixed(2)}`;
    const body = refund ? `We refunded ${amount} for receipt ${info.receipt}.` : `Receipt ${info.receipt}: ${amount}.`;
    const resolved = { ...binding, operation: operation('resolve'), status: 'resolved' };
    const sent = {
      ...binding,
      operation: operation('send'),
      status: 'sent',
      to: info.address,
      body,
      inReplyTo: info.messageId,
    };
    const posted = {
      ...binding,
      operation: operation('refund'),
      status: 'posted',
      charge,
      cents,
      currency,
      approval: info.approval?.id ?? '',
    };
    const dispatch = async (effect: Effect, write: (id: string) => Promise<void>) => {
      const id = operation(effect);
      if (await port.claim(id)) {
        try {
          await write(id);
        } catch {
          return port.read(binding);
        }
      }
      return port.read(binding);
    };
    let history = await port.read(binding);
    const open = () => matches(history.current, { ...binding, status: 'open', operation: '' });
    const done = () => matches(history.current, resolved);
    const paid = () =>
      refund ? history.refunds.length === 1 && matches(history.refunds[0]!, posted) : history.refunds.length === 0;
    if ((!open() && !done()) || (open() && history.sent.length) || (!refund && history.refunds.length))
      return reconcile();
    if (refund) {
      const approval = info.approval;
      if (!approval) return hold(info.finance, `Approve the ${amount} refund on ${charge}`, 'waiting');
      if (
        !approval.id.trim() ||
        !isDeepStrictEqual(approval, {
          ...binding,
          charge,
          cents,
          currency,
          id: approval.id,
          actor: info.finance,
          status: 'approved',
        })
      )
        return hold(info.finance, 'Verify finance authorization against the current charge and policy.');
      if (!history.refunds.length) {
        if (!open()) return reconcile();
        if (info.payment !== 'ready')
          return hold(info.finance, 'Confirm no refund posted and restore payment processing');
        const claim = await port.claim(posted.operation, info.charge);
        if (claim === 'limit')
          return hold(
            info.finance,
            'Check the refund spending limit and outstanding holds before requesting a new approval.',
          );
        if (claim)
          await port.postRefund(posted.operation, approval).catch(error => {
            if (typeof error?.code === 'string' && error.code.startsWith('42')) throw error;
          });
        history = await port.read(binding);
      }
      if (
        port.reconcileRefund &&
        !(await port.reconcileRefund(
          posted.operation,
          paid() ? history.refunds[0] : undefined,
          !history.refunds.length && (await port.refundAbsent?.(posted.operation)) === true,
        ))
      )
        return reconcile();
      if (!paid()) return reconcile();
    }
    if (open() && !history.sent.length) history = await dispatch('resolve', id => port.resolve(id, binding));
    if (!paid() || !done()) return reconcile();
    if (!history.sent.length)
      history = await dispatch('send', id =>
        port.reply(id, {
          kind: 'gmail.messages.send',
          message: {
            to: [info.address],
            subject: `Re: ${binding.caseId}`,
            threadId: binding.thread,
            inReplyTo: info.messageId,
            body,
          },
        }),
      );
    if (!done() || !paid() || history.sent.length !== 1 || !matches(history.sent[0]!, sent)) return reconcile();
    return {
      status: 'verified',
      caseRecord: history.current.id,
      sentRecord: history.sent[0]!.id,
      ...(refund ? { refundRecord: history.refunds[0]!.id } : {}),
    };
  };
  const outcome = await run().catch(error => {
    if (typeof error?.code === 'string' && error.code.startsWith('42')) throw error;
    return reconcile();
  });
  await port.record(ticket, outcome);
  return outcome;
}
