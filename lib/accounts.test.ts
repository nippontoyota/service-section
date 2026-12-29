import assert from 'node:assert/strict';
import test from 'node:test';
import { fixtureSnapshot } from './test-fixtures';
import { dailyCollections, moneyMethod, unpaidCredit } from './accounts';
import { spreadsheet } from './spreadsheet';
import type { Payment } from './desk';
import type { Settlement } from './settlement';

const pay = (id: string, bill: string, amount: number, method: string, at: string, extra: Partial<Payment> = {}): Payment =>
 ({ id, bill_id: bill, amount_paise: amount, method, occurred_at: at, recorded_at: at, recorded_by: 'demo-cashier', source: 'cashier', reversal_of: null, reason: null, ...extra });

test('card typed under Other counts as Card, and unclear entries stay Other', () => {
 for (const typed of ['Card', 'Other: card', 'Other: CARD PYMT', 'Other: credit card']) assert.equal(moneyMethod(typed), 'Card');
 for (const typed of ['Other: paid', 'Other: QR CODE', 'Other: discarded', 'not stated']) assert.equal(moneyMethod(typed), 'Other');
 assert.equal(moneyMethod('Cash'), 'Cash'); assert.equal(moneyMethod('Demand Draft'), 'Demand Draft');
});

test('a day of collections follows the Indian date and keeps insurer money apart', () => {
 const data = fixtureSnapshot();
 data.payments = [
  pay('late', 'sample-0', 100, 'Cash', '2026-12-28T18:29:00Z'), // 11:59 pm on the 28th
  pay('cash', 'sample-0', 5000, 'Cash', '2026-12-28T18:31:00Z'), // 12:01 am on the 29th
  pay('g1', 'sample-1', 20000, 'GPay', '2026-12-29T05:00:00Z', { transaction_id: 'ab12' }),
  pay('g2', 'sample-2', 30000, 'GPay', '2026-12-29T05:00:00Z', { transaction_id: 'AB12 ' }),
  pay('card', 'sample-3', 7000, 'Other: CARD', '2026-12-29T06:00:00Z'),
  pay('back', 'sample-0', -1000, 'Cash', '2026-12-29T07:00:00Z', { reversal_of: 'cash' }),
  pay('ins', 'sample-4', 90000, 'Cheque', '2026-12-29T08:00:00Z', { payer: 'insurer', transaction_id: '55' }),
  pay('old', 'sample-0', 99999, 'Cash', '2026-12-29T08:00:00Z', { is_archived: true }),
  pay('hidden', 'not-in-this-branch', 99999, 'Cash', '2026-12-29T08:00:00Z'),
 ];
 const day = dailyCollections(data, '2026-12-29');
 assert.deepEqual(day.lines.map(l => l.payment.id), ['ins', 'back', 'card', 'g1', 'g2', 'cash']);
 assert.deepEqual(day.total('customer'), { count: 5, amount: 61000 });
 assert.deepEqual(day.total('Cash'), { count: 2, amount: 4000 });
 assert.deepEqual(day.total('GPay'), { count: 2, amount: 50000 });
 assert.deepEqual(day.total('Card'), { count: 1, amount: 7000 });
 assert.deepEqual(day.total('Cheque'), { count: 0, amount: 0 });
 assert.deepEqual(day.total('insurer'), { count: 1, amount: 90000 });
 assert.deepEqual(day.lines.find(l => l.payment.id === 'g1')!.together, { count: 2, amount: 50000 });
 assert.equal(day.lines.find(l => l.payment.id === 'card')!.together, null);
 assert.deepEqual(dailyCollections(data, '2026-12-28').lines.map(l => l.payment.id), ['late']);
});

test('unpaid credit lists what is left on approved credit only, longest unpaid first', () => {
 const data = fixtureSnapshot();
 data.payments = [pay('part', 'sample-1', 130500, 'Cash', '2026-12-20T05:00:00Z'), pay('full', 'sample-2', 1488100, 'Cash', '2026-12-20T05:00:00Z')];
 const credit = (approved: string, extra: Partial<Settlement> = {}): Settlement => ({ id: 's' + approved, number: 1, kind: 'credit', state: 'approved', details: { dueDate: '2026-12-29' }, revoked: false, created_at: '2026-12-01T05:00:00Z', approved_at: approved, recorded_by: null, ...extra });
 data.bills = data.bills.map((b, i) => ({ ...b, settlement: [credit('2026-12-28T19:00:00Z'), credit('2026-12-20T05:00:00Z', { details: { dueDate: '2026-12-20' } }), credit('2026-12-10T05:00:00Z'),
  credit('2026-12-10T05:00:00Z', { state: 'pending' }), credit('2026-12-10T05:00:00Z', { kind: 'insurance' }), credit('2026-12-10T05:00:00Z', { revoked: true })][i] }));
 const rows = unpaidCredit(data, '2026-12-29');
 assert.deepEqual(rows.map(r => [r.bill.id, r.left, r.days, r.overdue]), [['sample-1', 4000000, 9, true], ['sample-0', 2000000, 0, false]]);
 data.bills[1].cancelled_at = '2026-12-21T05:00:00Z';
 assert.deepEqual(unpaidCredit(data, '2026-12-29').map(r => r.bill.id), ['sample-0']);
});

test('the Excel file keeps text as text and every file inside it readable', () => {
 const file = spreadsheet({ name: 'Day: 29/12', columns: [{ title: 'Reference', width: 20 }, { title: 'Amount', width: 12 }, { title: 'Date', width: 12 }],
  rows: [['006312345678901234', { paise: 123456 }, { date: '2026-12-29' }], ['=1+1 <A & "B">\u0001', { paise: -5 }, null]], total: ['Total', { paise: 123451 }, null] });
 assert.deepEqual([...file.slice(0, 4)], [0x50, 0x4b, 3, 4]);
 const text = new TextDecoder().decode(file);
 assert.match(text, /<t xml:space="preserve">006312345678901234<\/t>/);
 assert.match(text, /=1\+1 &lt;A &amp; &quot;B&quot;&gt;<\/t>/); assert.doesNotMatch(text, /<f>/);
 assert.match(text, /<v>1234\.56<\/v>/); assert.match(text, /<v>-0\.05<\/v>/); assert.match(text, /<c r="C2" s="3"><v>46385<\/v>/);
 assert.match(text, /sheet name="Day  29 12"/);
});
