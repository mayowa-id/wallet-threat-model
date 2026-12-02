import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHmac } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { SqliteLedgerStore } from './ledger-store.mjs';
import { Wallet } from './wallet.mjs';

function database(t) {
  const directory = mkdtempSync(join(tmpdir(), 'reference-ledger-'));
  const path = join(directory, 'ledger.sqlite');
  const stores = new Set();
  t.after(() => {
    for (const store of stores) store.close();
    rmSync(directory, { recursive: true });
  });
  return {
    path,
    open(balances, options = {}) {
      const store = new SqliteLedgerStore(path);
      stores.add(store);
      return {
        wallet: new Wallet(balances, { ...options, store }),
        close() {
          store.close();
          stores.delete(store);
        },
      };
    },
  };
}

test('V4 and V6: reopening the ledger preserves holds and operation identity', async (t) => {
  const db = database(t);
  const interrupted = spawnSync(process.execPath, ['--input-type=module', '--eval', `
    import { SqliteLedgerStore } from ${JSON.stringify(new URL('./ledger-store.mjs', import.meta.url).href)};
    import { Wallet } from ${JSON.stringify(new URL('./wallet.mjs', import.meta.url).href)};
    const store = new SqliteLedgerStore(process.argv[1]);
    const wallet = new Wallet({ alice: 100, bob: 0 }, { store, now: () => 123 });
    wallet.transfer('transfer-1', 'alice', 'bob', 10);
    wallet.holdWithdrawal('payout-1', 'alice', 'bank', 60);
    await wallet.submitWithdrawal('payout-1', {
      resolveOrSubmit() { process.exit(42); },
    });
  `, db.path], { encoding: 'utf8' });
  assert.equal(interrupted.status, 42, interrupted.stderr || interrupted.error?.message);

  const second = db.open({});
  assert.equal(second.wallet.available('alice'), 30);
  assert.deepEqual(second.wallet.pendingPayouts, [{ id: 'payout-1', heldAt: 123, submitted: true }]);
  second.wallet.transfer('transfer-1', 'alice', 'bob', 10);
  assert.throws(() => second.wallet.transfer('transfer-1', 'alice', 'bob', 11), /already bound/);
  assert.equal(await second.wallet.submitWithdrawal('payout-1', {
    resolveOrSubmit(payout) {
      assert.equal(payout.id, 'payout-1');
      return 'settled';
    },
  }), 'posted');
  second.close();

  const { wallet } = db.open({});
  assert.equal(await wallet.submitWithdrawal('payout-1', {
    resolveOrSubmit() { assert.fail('Posted payout was submitted again'); },
  }), 'posted');
  assert.deepEqual(wallet.journal.map(({ id }) => id), ['transfer-1', 'payout-1']);
  assert.equal(wallet.available('alice'), 30);
  assert.equal(wallet.available('bob'), 10);
  assert.deepEqual(wallet.pendingPayouts, []);
});

test('V4 and V7: separate connections observe holds and apply a payout outcome once', async (t) => {
  const db = database(t);
  const secret = Buffer.from('synthetic-ledger-test-secret');
  const { wallet: first } = db.open({ alice: 100, bob: 0 }, { providerSecret: secret });
  const { wallet: second } = db.open({}, { providerSecret: secret });
  first.holdWithdrawal('payout-1', 'alice', 'bank', 75);
  assert.throws(() => second.transfer('transfer-1', 'alice', 'bob', 75), /Insufficient funds/);

  const body = Buffer.from(JSON.stringify({
    id: 'event-1', reference: 'payout-1', kind: 'withdrawal', outcome: 'settled', amount: 75, currency: 'USD',
  }));
  const signature = createHmac('sha256', secret).update(body).digest('hex');
  assert.equal(await first.submitWithdrawal('payout-1', {
    resolveOrSubmit() {
      assert.equal(second.applyProviderEvent(body, signature), 'applied');
      return 'settled';
    },
  }), 'posted');
  assert.equal(db.open({}, { providerSecret: secret }).wallet.applyProviderEvent(body, signature), 'duplicate');
  assert.equal(second.journal.length, 1);
  assert.equal(second.available('alice'), 25);
});
