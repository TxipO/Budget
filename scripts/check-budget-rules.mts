// Run: npx tsx scripts/check-budget-rules.mts
import assert from 'node:assert';
import { freeBalanceDelta, isBudgetRelevant } from '../src/lib/budgetRules.ts';

const row = (type: string, amount = 100, savingsWithdrawal = false) => ({ amount, savingsWithdrawal, isTransfer: false, poolCorrection: false, category: { type } });

assert.strictEqual(freeBalanceDelta(row('income')), 100);
assert.strictEqual(freeBalanceDelta(row('external')), 100, 'not earned, still real money');
// incoming bank rows carry savingsWithdrawal=true; it must not flip an external one
assert.strictEqual(freeBalanceDelta(row('external', 100, true)), 100);
assert.strictEqual(freeBalanceDelta(row('expense')), -100);
assert.strictEqual(freeBalanceDelta(row('savings')), -100, 'deposit');
assert.strictEqual(freeBalanceDelta(row('savings', 100, true)), 100, 'withdrawal');
assert.strictEqual(freeBalanceDelta(row('transfer')), 0);
assert.ok(isBudgetRelevant(row('external')));
console.log('ok');
