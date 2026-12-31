import assert from 'node:assert/strict';
import test from 'node:test';
import { fixtureSnapshot } from './test-fixtures';
import { accountsBills, billMoney, chosenDays, collectionLines, dayReceipts, findPayments, linesInView, linesTotal, moneyMethod, receiptGroup, receiptsByDay, unpaidCredit, type CollectionView } from './accounts';
import { spreadsheet } from './spreadsheet';
import { report, type Payment } from './desk';
import type { Settlement } from './settlement';

const pay = (id: string, bill: string, amount: number, method: string, at: string, extra: Partial<Payment> = {}): Payment =>
 ({ id, bill_id: bill, amount_paise: amount, method, occurred_at: at, recorded_at: at, recorded_by: 'demo-cashier', source: 'cashier', reversal_of: null, reason: null, ...extra });

test('card typed under Other counts as Card, and unclear entries stay Other', () => {
 for (const typed of ['Card', 'Other: card', 'Other: CARD PYMT', 'Other: credit card']) assert.equal(moneyMethod(typed), 'Card');
 for (const typed of ['Other: paid', 'Other: QR CODE', 'Other: discarded', 'not stated']) assert.equal(moneyMethod(typed), 'Other');
 assert.equal(moneyMethod('Cash'), 'Cash'); assert.equal(moneyMethod('Demand Draft'), 'Demand Draft');
});

test('receipts fall under the heads Tally uses', () => {
 const under = (group: string, methods: string[]) => { for (const m of methods) assert.equal(receiptGroup(m), group, m); };
 under('Cash', ['Cash', 'Other: CASH']); under('Card', ['Card', 'Other: CARD PYMT', 'Other: CARD OPYMT']); under('Cheque / DD', ['Cheque', 'Demand Draft']);
 under('FT', ['GPay', 'Bank Transfer', 'Other: FT 16987', 'Other: FT 12-12-2026', 'Other: NFT/SOME FIRM/AXSK1/AXIS BANK', 'Other: UPI IN/6346/98@federal', 'Other: QR CODE', 'Other: neft']);
 under('Other', ['Other: paid', 'Other: PAID', 'Other: ADVANCE ADJUSTED', 'Other: 20559', 'Other: ZERO BILL', 'Other: gift', 'not stated']);
});

test('the day of receipts counts money received that day, whenever the bill was made', () => {
 const data = fixtureSnapshot(); data.bills[0].uploads!.confirmed_at = '2026-11-01T05:00:00Z';
 data.payments = [pay('late', 'sample-0', 700, 'Cash', '2026-12-30T12:00:00Z'), pay('early', 'sample-1', 5000, 'Cash', '2026-12-30T04:00:00Z'), pay('ft', 'sample-1', 20000, 'Other: FT 1', '2026-12-30T05:00:00Z'), pay('gp', 'sample-2', 1000, 'GPay', '2026-12-30T05:30:00Z'),
  pay('back', 'sample-1', -5000, 'Cash', '2026-12-30T06:00:00Z', { reversal_of: 'early' }), pay('ins', 'sample-3', 90000, 'Bank Transfer', '2026-12-30T08:00:00Z', { payer: 'insurer' }), pay('other-day', 'sample-0', 99, 'Card', '2026-12-29T08:00:00Z'), pay('odd', 'sample-0', 300, 'Other: paid', '2026-12-30T09:00:00Z')];
 const day = dayReceipts(data, '2026-12-30'), of = (group: string) => day.find(g => g.group === group)!;
 assert.deepEqual(of('Cash').rows.map(r => r.payment.id), ['early', 'back', 'late'], 'in the order they were recorded'); assert.equal(of('Cash').total, 700, 'a reversal is taken off');
 assert.equal(of('FT').total, 21000, 'the insurer\'s transfer is not the cashier\'s'); assert.equal(of('Card').total, 0); assert.equal(of('Other').total, 300);
 assert.equal(day.reduce((n, g) => n + g.total, 0), 22000, 'the heads add up to everything the cashier took');
});

test('a range of days includes both ends and splits into the same days', () => {
 const data = fixtureSnapshot(); data.payments = [pay('before', 'sample-0', 1, 'Cash', '2026-12-27T18:29:59Z'), pay('first', 'sample-0', 1000, 'Cash', '2026-12-27T18:30:00Z'), pay('ft', 'sample-1', 2000, 'GPay', '2026-12-28T05:00:00Z'), pay('last', 'sample-2', 4000, 'Card', '2026-12-30T18:29:59Z'), pay('after', 'sample-0', 1, 'Cash', '2026-12-30T18:30:00Z'), pay('ins', 'sample-3', 9, 'Cheque', '2026-12-29T05:00:00Z', { payer: 'insurer' })];
 const range = dayReceipts(data, '2026-12-28', '2026-12-30'), days = receiptsByDay(range), whole = range.reduce((n, g) => n + g.total, 0);
 assert.equal(whole, 7000); assert.deepEqual(days.map(d => [d.day, d.total]), [['2026-12-28', 3000], ['2026-12-30', 4000]], 'days with no receipts are left out'); assert.equal(days.reduce((n, d) => n + d.total, 0), whole);
 for (const d of days) for (const g of dayReceipts(data, d.day)) assert.equal(d.totals[g.group], g.total, 'each day matches that day on its own');
 assert.deepEqual(receiptsByDay(dayReceipts(data, '2020-01-01', '2020-01-31')), []);
});

test('quick choices follow the calendar', () => {
 assert.deepEqual(chosenDays({ kind: 'today' }, '2026-12-31'), { from: '2026-12-31', to: '2026-12-31' }); assert.deepEqual(chosenDays({ kind: 'today' }, '2027-01-01'), { from: '2027-01-01', to: '2027-01-01' }, 'moves on at midnight');
 assert.deepEqual(chosenDays({ kind: 'month' }, '2026-12-31'), { from: '2026-12-01', to: '2026-12-31' }); assert.deepEqual(chosenDays({ kind: 'day', from: '2026-12-02' }, '2026-12-31'), { from: '2026-12-02', to: '2026-12-02' });
 assert.deepEqual(chosenDays({ kind: 'range', from: '2026-12-02', to: '2026-12-09' }, '2026-12-31'), { from: '2026-12-02', to: '2026-12-09' });
});

test('all bills can be limited to the days they were submitted', () => {
 const data = fixtureSnapshot(); data.bills.forEach((b, i) => { b.uploads!.confirmed_at = `2026-12-${10 + i}T05:00:00Z`; }); const count = (from?: string, to?: string) => accountsBills(data, { from, to }).views.all.length;
 assert.equal(count(), data.bills.length); assert.equal(count('2026-12-11', '2026-12-12'), 2); assert.equal(count('2026-12-11'), data.bills.length - 1); assert.equal(count(undefined, '2026-12-10'), 1); assert.equal(count('2027-01-01'), 0);
});

test('a sheet can carry its totals above the table', () => {
 const text = new TextDecoder().decode(spreadsheet({ name: 'R', intro: [['Report'], [], ['Cash', { number: 2 }, { paise: 70050 }]], columns: [{ title: 'Head', width: 9 }, { title: 'Amount', width: 9 }], rows: [['Cash', { paise: 100 }]], total: ['Total', { paise: 100 }] }));
 assert.match(text, /<c r="C3" s="4"><v>700.5<\/v>/); assert.match(text, /<c r="A4" s="1"[^>]*><is><t[^>]*>Head/); assert.match(text, /<c r="B5" s="2"><v>1</); assert.match(text, /<c r="A6"[^>]*><is><t[^>]*>Total/); assert.match(text, /autoFilter ref="A4:B5"/); assert.doesNotMatch(text, /state="frozen"/);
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
 const lines = collectionLines(data), day = { lines: lines.filter(l => l.day === '2026-12-29'), total: (view: CollectionView) => { const rows = linesInView(day.lines, view); return { count: rows.length, amount: linesTotal(rows) }; } };
 assert.deepEqual(day.lines.map(l => l.payment.id), ['ins', 'back', 'card', 'g1', 'g2', 'cash']);
 assert.deepEqual(day.total('customer'), { count: 5, amount: 61000 });
 assert.deepEqual(day.total('Cash'), { count: 2, amount: 4000 });
 assert.deepEqual(day.total('GPay'), { count: 2, amount: 50000 });
 assert.deepEqual(day.total('Card'), { count: 1, amount: 7000 });
 assert.deepEqual(day.total('Cheque'), { count: 0, amount: 0 });
 assert.deepEqual(day.total('insurer'), { count: 1, amount: 90000 });
 assert.deepEqual(day.lines.find(l => l.payment.id === 'g1')!.together, { count: 2, amount: 50000 });
 assert.equal(day.lines.find(l => l.payment.id === 'card')!.together, null);
 assert.deepEqual(lines.filter(l => l.day === '2026-12-28').map(l => l.payment.id), ['late']);
});

test('a payment is found by reference, invoice, vehicle, customer or amount', () => {
 const data = fixtureSnapshot();
 data.payments = [
  pay('one', 'sample-0', 175050, 'GPay', '2026-12-29T05:00:00Z', { transaction_id: '6365-1234' }),
  pay('two', 'sample-2', 150000, 'GPay', '2026-12-29T05:01:00Z', { transaction_id: '6365-1234' }),
  pay('three', 'sample-3', 75050, 'Cash', '2026-12-28T05:00:00Z'),
  pay('four', 'sample-4', 90000, 'Card', '2026-12-28T05:00:00Z', { transaction_id: '75050' }),
 ];
 const lines = collectionLines(data), found = (q: string) => findPayments(lines, q).map(l => l.payment.id).sort();
 assert.deepEqual(found('63651234'), ['one', 'two']); assert.deepEqual(found(' 6365-12 '), ['one', 'two']);
 assert.deepEqual(found('1750.50'), ['one']); assert.deepEqual(found('₹1,750.50'), ['one']); assert.deepEqual(found('1,750'), ['one']);
 assert.deepEqual(found('3250.5'), ['one', 'two']); // the one amount the bank shows
 assert.deepEqual(found('750.50'), ['three']); assert.deepEqual(found('75050'), ['four']);
 assert.deepEqual(found('demo-2603'), ['three']); assert.deepEqual(found('kl07ab1234'), ['one']); assert.deepEqual(found('asha'), ['one', 'two']);
 assert.deepEqual(found('nothing like this'), []); assert.deepEqual(found('--'), []); assert.equal(found('').length, 4);
});

test('the bill list keeps the same paid and unpaid figures as Overview', () => {
 const data = fixtureSnapshot(), note = data.bills[4];
 data.payments.push(pay('part', 'sample-3', 75900, 'Cash', '2026-12-29T05:00:00Z'));
 data.bills[2] = { ...data.bills[2], cancelled_at: '2026-12-29T05:00:00Z' };
 data.bills[4] = { ...note, amount_paise: null, amount_evidence: 'No monetary total stated; warranty', field_confidence: { document: { kind: 'warranty_note', billType: 'Warranty note', billedTo: '', typeEvidence: '' } } };
 data.bills[5] = { ...data.bills[5], uploads: { original_filename: 'late.pdf', confirmed_at: '2099-01-01T00:00:00Z' } };
 const list = accountsBills(data), overview = report(data);
 assert.deepEqual(list.views.unpaid.map(b => b.id), ['sample-5', 'sample-3']);
 for (const view of ['paid', 'unpaid'] as const) assert.deepEqual(new Set(list.views[view].map(b => b.id)), new Set(overview[view].map(b => b.id)));
 assert.equal(list.totals.paid, overview.paidAmount); assert.equal(list.totals.unpaid, overview.unpaidAmount); assert.equal(list.totals.unpaid, 950000 + 1200000);
 assert.equal(list.views.all.length, 6); assert.equal(list.totals.all, 2000000 + 4130500 + 1275900 + 950000);
 assert.deepEqual(accountsBills(data, { query: 'asha' }).views.paid.map(b => b.id), ['sample-0']);
 assert.equal(accountsBills(data, { kind: 'credit' }).views.all.length, 0); assert.equal(accountsBills(data, { advisor: 'someone else' }).views.all.length, 0);
 data.bills[3] = { ...data.bills[3], uploads: { original_filename: 'draft.pdf', confirmed_at: null } };
 assert.equal(accountsBills(data).views.all.length, 5);
});

test('an insurance bill splits what the customer and the insurer still owe', () => {
 const data = fixtureSnapshot();
 const bill = { ...data.bills[0], customer_share_paise: 200000, settlement: { id: 's', number: 1, kind: 'insurance' as const, state: 'approved' as const, details: {}, revoked: false, created_at: '2026-12-01T05:00:00Z', recorded_by: null } };
 const payments = [pay('c', bill.id, 200000, 'Cash', '2026-12-29T05:00:00Z'), pay('i', bill.id, 800000, 'Cheque', '2026-12-29T05:00:00Z', { payer: 'insurer' })];
 assert.deepEqual(billMoney(bill, payments), { billed: 2000000, received: 1000000, left: 1000000, shares: { customer: { total: 200000, left: 0 }, insurer: { total: 1800000, left: 1000000 } } });
 assert.equal(billMoney(data.bills[1], []).shares, null);
 assert.equal(billMoney({ ...data.bills[1], cancelled_at: '2026-12-29T05:00:00Z' }, []).left, 0);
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
