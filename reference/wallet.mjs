import { createHmac, timingSafeEqual } from 'node:crypto';

// Reference model. Amounts are integer minor units in one currency.
export class Wallet {
  #balances;
  #currency;
  #providerSecret;
  #now;
  #store;
  #adjustmentProposers;
  #adjustmentApprovers;
  #operations = new Map();
  #depositsByReference = new Map();
  #providerEvents = new Map();
  #exceptions = new Map();
  #journal = [];

  constructor(balances, {
    currency = 'USD', providerSecret, adjustmentProposers = [], adjustmentApprovers = [], now = Date.now, store,
  } = {}) {
    if (typeof currency !== 'string' || !/^[A-Z]{3}$/.test(currency)) throw new Error('Invalid currency');
    if (providerSecret !== undefined && (!Buffer.isBuffer(providerSecret) || providerSecret.length === 0)) {
      throw new Error('Invalid provider secret');
    }
    this.#currency = currency;
    this.#now = now;
    this.#providerSecret = providerSecret && Buffer.from(providerSecret);
    this.#adjustmentProposers = new Set(adjustmentProposers);
    this.#adjustmentApprovers = new Set(adjustmentApprovers);
    this.#balances = new Map(Object.entries(balances));
    for (const balance of this.#balances.values()) {
      if (!Number.isSafeInteger(balance) || balance < 0) throw new Error('Invalid balance');
    }
    this.#store = store;
    if (store) store.update((state) => {
      if (state) this.#restore(state);
      return this.#snapshot();
    });
  }

  #snapshot() {
    return {
      version: 1, currency: this.#currency, balances: [...this.#balances],
      operations: [...this.#operations], depositsByReference: [...this.#depositsByReference],
      providerEvents: [...this.#providerEvents], exceptions: [...this.#exceptions], journal: this.#journal,
    };
  }

  #restore(state) {
    if (state.version !== 1 || state.currency !== this.#currency) throw new Error('Incompatible ledger snapshot');
    this.#balances = new Map(state.balances);
    this.#operations = new Map(state.operations);
    this.#depositsByReference = new Map(state.depositsByReference);
    this.#providerEvents = new Map(state.providerEvents);
    this.#exceptions = new Map(state.exceptions);
    this.#journal = state.journal;
  }

  #refresh() {
    if (this.#store) this.#restore(this.#store.read());
  }

  #mutate(change) {
    if (!this.#store) return change();
    let result;
    this.#store.update((state) => {
      this.#restore(state);
      result = change();
      return this.#snapshot();
    });
    return result;
  }

  available(account) {
    this.#refresh();
    return this.#available(account);
  }

  #available(account) {
    if (!this.#balances.has(account)) throw new Error('Unknown account');
    let available = this.#balances.get(account);
    for (const { intent, state } of this.#operations.values()) {
      if (state === 'held' && intent.account === account) available -= intent.amount;
    }
    return available;
  }

  get journal() {
    this.#refresh();
    return structuredClone(this.#journal);
  }

  get providerExceptions() {
    this.#refresh();
    return structuredClone([...this.#exceptions.values()]);
  }

  get postedProviderMovements() {
    this.#refresh();
    const movements = [];
    for (const [id, { intent, state }] of this.#operations) {
      if (state !== 'posted' || !['deposit', 'withdrawal'].includes(intent.kind)) continue;
      movements.push({
        kind: intent.kind,
        reference: intent.kind === 'deposit' ? intent.reference : id,
        amount: intent.amount,
        currency: this.#currency,
      });
    }
    return movements;
  }

  get pendingPayouts() {
    this.#refresh();
    const payouts = [];
    for (const [id, operation] of this.#operations) {
      if (operation.state === 'held') {
        payouts.push({ id, heldAt: operation.heldAt, submitted: operation.submitted === true });
      }
    }
    return payouts;
  }

  #begin(id, intent) {
    if (typeof id !== 'string' || !id || !Number.isSafeInteger(intent.amount) || intent.amount <= 0) {
      throw new Error('Invalid operation');
    }
    const existing = this.#operations.get(id);
    if (existing && JSON.stringify(existing.intent) !== JSON.stringify(intent)) {
      throw new Error('Operation ID already bound to different details');
    }
    return existing;
  }

  #requireFunds(account, amount) {
    if (this.#available(account) < amount) throw new Error('Insufficient funds');
  }

  // Staff IDs must come from the authenticated caller context.
  proposeAdjustment(id, actor, { account, delta, reason }) {
    return this.#mutate(() => this.#proposeAdjustment(id, actor, account, delta, reason));
  }

  #proposeAdjustment(id, actor, account, delta, reason) {
    if (typeof actor !== 'string' || !actor || !this.#adjustmentProposers.has(actor)) {
      throw new Error('Adjustment proposal permission required');
    }
    if (!this.#balances.has(account)) throw new Error('Unknown account');
    if (!Number.isSafeInteger(delta) || delta === 0 || typeof reason !== 'string' || !reason.trim()) {
      throw new Error('Adjustment requires a nonzero amount and reason');
    }
    const intent = { kind: 'adjustment', account, delta, amount: Math.abs(delta), reason: reason.trim(), actor };
    const existing = this.#begin(id, intent);
    if (existing) return existing.state;
    this.#operations.set(id, { intent, state: 'pending' });
    return 'pending';
  }

  approveAdjustment(id, approver) {
    return this.#mutate(() => this.#approveAdjustment(id, approver));
  }

  #approveAdjustment(id, approver) {
    if (typeof approver !== 'string' || !approver || !this.#adjustmentApprovers.has(approver)) {
      throw new Error('Adjustment approval permission required');
    }
    const operation = this.#operations.get(id);
    if (operation?.intent.kind !== 'adjustment') throw new Error('Unknown adjustment');
    const { account, delta, reason, actor } = operation.intent;
    if (actor === approver) throw new Error('Independent approval required');
    if (operation.state === 'posted') {
      if (operation.approver !== approver) throw new Error('Adjustment already approved');
      return 'posted';
    }
    if (delta < 0) this.#requireFunds(account, -delta);
    this.#postCounterpartyMovement(id, account, delta, { adjustment: { actor, approver, reason } });
    operation.approver = approver;
    operation.state = 'posted';
    return 'posted';
  }

  transfer(id, account, recipient, amount) {
    this.#mutate(() => this.#transfer(id, account, recipient, amount));
  }

  #transfer(id, account, recipient, amount) {
    const intent = { kind: 'transfer', account, recipient, amount };
    if (this.#begin(id, intent)) return;
    this.#requireFunds(account, amount);
    if (account === recipient || !this.#balances.has(recipient)) throw new Error('Invalid recipient');
    const recipientBalance = this.#balances.get(recipient) + amount;
    if (!Number.isSafeInteger(recipientBalance)) throw new Error('Balance overflow');
    this.#balances.set(account, this.#balances.get(account) - amount);
    this.#balances.set(recipient, recipientBalance);
    this.#journal.push({ id, entries: [{ account, delta: -amount }, { account: recipient, delta: amount }] });
    this.#operations.set(id, { intent, state: 'posted' });
  }

  holdWithdrawal(id, account, destination, amount) {
    this.#mutate(() => this.#holdWithdrawal(id, account, destination, amount));
  }

  #holdWithdrawal(id, account, destination, amount) {
    if (typeof destination !== 'string' || !destination) throw new Error('Invalid destination');
    const intent = Object.freeze({ kind: 'withdrawal', account, destination, amount });
    if (this.#begin(id, intent)) return;
    this.#requireFunds(account, amount);
    this.#operations.set(id, { intent, state: 'held', heldAt: this.#now() });
  }

  registerDeposit(id, account, reference, amount) {
    this.#mutate(() => this.#registerDeposit(id, account, reference, amount));
  }

  #registerDeposit(id, account, reference, amount) {
    if (!this.#balances.has(account)) throw new Error('Unknown account');
    if (typeof reference !== 'string' || !reference) throw new Error('Invalid provider reference');
    const intent = { kind: 'deposit', account, reference, amount };
    if (this.#begin(id, intent)) return;
    if (this.#depositsByReference.has(reference)) throw new Error('Provider reference already assigned');
    this.#operations.set(id, { intent, state: 'pending' });
    this.#depositsByReference.set(reference, id);
  }

  async submitWithdrawal(id, provider) {
    const submission = this.#mutate(() => {
      const operation = this.#operations.get(id);
      if (operation?.intent.kind !== 'withdrawal') throw new Error('Unknown withdrawal');
      if (operation.state !== 'held') return { state: operation.state };
      operation.submitted = true;
      return { payout: Object.freeze({ id, ...operation.intent }) };
    });
    if (!submission.payout) return submission.state;
    // The provider adapter must resolve by ID and deduplicate any submission.
    const outcome = await provider.resolveOrSubmit(submission.payout);
    return this.#mutate(() => this.#finishWithdrawal(id, outcome));
  }

  #finishWithdrawal(id, outcome) {
    const operation = this.#operations.get(id);
    if (outcome === 'unknown') return operation.state;
    if (outcome !== 'settled' && outcome !== 'failed') throw new Error('Unknown provider outcome');
    if (this.#applyProviderOutcome(id, operation, outcome) === 'conflict') {
      this.#recordConflict({ operationId: id, outcome, source: 'payout response' });
    }
    return operation.state;
  }

  #applyProviderOutcome(id, operation, outcome) {
    const isDeposit = operation.intent.kind === 'deposit';
    const target = outcome === 'settled' ? 'posted' : isDeposit ? 'failed' : 'released';
    if (operation.state === target) return 'duplicate';
    if (operation.state !== (isDeposit ? 'pending' : 'held')) return 'conflict';
    if (target === 'posted') {
      this.#postProviderMovement(id, operation, isDeposit);
    }
    operation.state = target;
    return 'applied';
  }

  #postProviderMovement(id, operation, isDeposit) {
    const { account, amount } = operation.intent;
    this.#postCounterpartyMovement(id, account, isDeposit ? amount : -amount);
  }

  #postCounterpartyMovement(id, account, delta, metadata = {}) {
    const balance = this.#balances.get(account) + delta;
    if (!Number.isSafeInteger(balance)) throw new Error('Balance overflow');
    this.#balances.set(account, balance);
    this.#journal.push({ id, entries: [{ account, delta }, { account: null, delta: -delta }], ...metadata });
  }

  #recordConflict(details) {
    this.#exceptions.set(JSON.stringify(details), details);
    return 'conflict';
  }

  applyProviderEvent(body, signature) {
    if (!Buffer.isBuffer(body) || !this.#providerSecret) {
      throw new Error('Expected raw event bytes and a configured secret');
    }
    const expected = createHmac('sha256', this.#providerSecret).update(body).digest();
    if (typeof signature !== 'string' || !/^[a-f0-9]{64}$/i.test(signature) ||
        !timingSafeEqual(expected, Buffer.from(signature, 'hex'))) return 'unauthenticated';

    let event;
    try {
      event = JSON.parse(body.toString('utf8'));
    } catch {
      return 'invalid';
    }
    if (!event || typeof event.id !== 'string' || !event.id ||
        typeof event.reference !== 'string' || !event.reference ||
        !['deposit', 'withdrawal'].includes(event.kind) ||
        !['settled', 'failed'].includes(event.outcome) ||
        !Number.isSafeInteger(event.amount) || event.amount <= 0 ||
        typeof event.currency !== 'string') return 'invalid';

    return this.#mutate(() => this.#applyVerifiedProviderEvent(event));
  }

  #applyVerifiedProviderEvent({ id: eventId, kind, reference, outcome, amount, currency }) {
    const fingerprint = JSON.stringify([kind, reference, outcome, amount, currency]);
    const previous = this.#providerEvents.get(eventId);
    if (previous !== undefined) {
      if (previous === fingerprint) return 'duplicate';
      return this.#recordConflict({ eventId, reason: 'Event ID reused with different details' });
    }

    const operationId = kind === 'deposit' ? this.#depositsByReference.get(reference) : reference;
    const operation = this.#operations.get(operationId);
    if (operation?.intent.kind !== kind || operation.intent.amount !== amount ||
        currency !== this.#currency || (kind === 'withdrawal' && !operation.submitted)) return 'mismatch';

    const result = this.#applyProviderOutcome(operationId, operation, outcome);
    if (result === 'conflict') this.#recordConflict({ eventId, operationId, outcome, source: 'callback' });
    this.#providerEvents.set(eventId, fingerprint);
    return result;
  }
}
