import assert from 'node:assert/strict';
import test from 'node:test';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import { fixtureSnapshot } from './test-fixtures';
import { byReceipt, creditByPerson, groupCreditCases, demoApproval, normalizeApprovalRequest, arrangementApproved } from './approval';
import { demoSettlement, normalizeSettlementRequest, payerBalance, releaseCleared } from './settlement';
import { demoAction } from './desk-demo';
import { approvedPdf } from './pdf/approved-copy';
import { customerContact } from './pdf/extract';

test('advisor request, TL correction and approval, cashier collection and follow-up stay separate', () => {
 let data=fixtureSnapshot(); data.payments=[]; data.bills=[{...data.bills[0],approval_status:'pending',approved_by:null,approved_at:null}];
 const advisor=data.staff.find(p=>p.role==='service_advisor')!, tl=data.staff.find(p=>p.role==='team_leader')!, cashier=data.staff.find(p=>p.role==='cashier')!;
 const id=data.bills[0].id;
 const details={insurer:'Insurance Ltd',contactPerson:'Claims desk',contactNumber:'+919876543210',responsibleStaffId:advisor.id,dueDate:'2099-12-01'};
 const act=(actor: typeof advisor, action: string, extra: Record<string, unknown>={})=>{
  const s=data.bills[0].settlement;
  const request=normalizeApprovalRequest({action,requestId:crypto.randomUUID(),settlementId:s?.id,revision:s?.revision,...extra});
  data=demoApproval(data,actor,request);return request;
 };
 const entries=[{billId:id,insurerPaise:1800000}];
 act(advisor,'save_request',{kind:'insurance',details,entries});
 assert.equal(releaseCleared(data.bills[0],[]),false);
 const collect=()=>demoSettlement(data,cashier,normalizeSettlementRequest({action:'collect_batch',requestId:crypto.randomUUID(),entries:[{billId:id,amountPaise:200000,method:'Cash'}],payer:'customer',details:{}}));
 assert.throws(collect,/TL approval/);
 assert.throws(()=>demoAction(data,cashier,'approve',id),/TL approval/);
 act(advisor,'submit_request');
 assert.throws(()=>act(advisor,'approve_request',{kind:'insurance',details,entries}),/Team Leader/);
 const beforeRevision=data.bills[0].settlement!.revision;
 act(tl,'return_request',{reason:'Correct split'});
 assert.throws(()=>demoApproval(data,tl,normalizeApprovalRequest({action:'approve_request',requestId:crypto.randomUUID(),settlementId:data.bills[0].settlement!.id,revision:beforeRevision,kind:'insurance',details,entries})),/changed/);
 act(advisor,'save_request',{kind:'insurance',details,entries});act(advisor,'submit_request');
 const approval=act(tl,'approve_request',{kind:'insurance',details:{...details,approvedBy:'forged'},entries});
 assert.deepEqual(demoApproval(data,tl,approval),data);
 assert.equal(data.bills[0].settlement!.approved_name,tl.full_name);
 assert.equal(data.bills[0].settlement!.details.approvedBy,undefined);
 assert.equal(data.payments.length,0);
 data=collect();assert.equal(releaseCleared(data.bills[0],data.payments),false);
 act(cashier,'acknowledge_request');assert.equal(releaseCleared(data.bills[0],data.payments),true);
 act(tl,'add_followup',{followup:{contact:'Claims desk',note:'Called insurer',nextDate:'2099-01-01',promisedDate:'2099-01-03'}});
 assert.equal(data.bills[0].settlement!.followups!.length,1);
 assert.equal(payerBalance(data.bills[0],data.payments,'insurer'),1800000);
 assert.throws(()=>demoSettlement(data,tl,normalizeSettlementRequest({action:'collect_batch',requestId:crypto.randomUUID(),entries:[{billId:id,amountPaise:100,method:'Cash'}],payer:'insurer',details:{}})),/cannot be recorded here/);
 assert.equal(arrangementApproved({...data.bills[0].settlement!,revoked:true}),false);
});

test('team leader can only issue a receipt once every bill in the case is fully paid, and issuing twice is a no-op', () => {
 let data=fixtureSnapshot(); data.payments=[]; data.bills=[{...data.bills[0],approval_status:'pending',approved_by:null,approved_at:null,settlement:undefined}];
 const advisor=data.staff.find(p=>p.role==='service_advisor')!, tl=data.staff.find(p=>p.role==='team_leader')!, cashier=data.staff.find(p=>p.role==='cashier')!;
 const id=data.bills[0].id, amount=data.bills[0].amount_paise!;
 const details={contactPerson:'Customer',contactNumber:'+919876543210',responsibleStaffId:advisor.id,dueDate:'2099-12-01',remarks:'Needs parts',employeeId:'101'};
 const act=(actor: typeof advisor, action: string, extra: Record<string, unknown>={})=>{
  const s=data.bills[0].settlement;
  const request=normalizeApprovalRequest({action,requestId:crypto.randomUUID(),settlementId:s?.id,revision:s?.revision,...extra});
  data=demoApproval(data,actor,request);return request;
 };
 const entries=[{billId:id,creditPaise:amount}];
 act(advisor,'save_request',{kind:'credit',details,entries});act(advisor,'submit_request');
 act(tl,'approve_request',{kind:'credit',details,entries});
 assert.throws(()=>act(tl,'issue_receipt'),/fully paid/,'not yet acknowledged, so approval_status is still pending');
 act(cashier,'acknowledge_request');
 assert.throws(()=>act(tl,'issue_receipt'),/fully paid/,'approved but nothing collected yet');
 assert.throws(()=>act(cashier,'issue_receipt'),/Team Leader/,'only the team leader can issue a receipt');
 data=demoSettlement(data,cashier,normalizeSettlementRequest({action:'collect_batch',requestId:crypto.randomUUID(),entries:[{billId:id,amountPaise:amount,method:'Cash'}],payer:'customer',details:{}}));
 assert.equal(data.bills[0].status,'paid');
 act(tl,'issue_receipt');
 const issued=data.bills[0].settlement!.receipt_number;
 assert.ok(issued,'a receipt number was assigned');
 assert.ok(data.bills[0].settlement!.receipt_issued_at);
 act(tl,'issue_receipt');
 assert.equal(data.bills[0].settlement!.receipt_number,issued,'issuing again is a no-op, not a new number');
});

test('accessories and counter sale staff get the same draft-request parity as service advisors', () => {
 const data = fixtureSnapshot();
 const cashier = data.staff.find(p => p.role === 'cashier')!;
 for (const role of ['accessories', 'counter_sale'] as const) {
  const actor = data.staff.find(p => p.role === role)!;
  const bill = { ...data.bills[1], uploaded_by: actor.id, approval_status: 'pending' as const, approved_by: null, approved_at: null, settlement: undefined, settlement_id: undefined };
  const local = { ...data, payments: [], bills: [bill] };
  const details = { contactPerson: 'Customer', contactNumber: '+919876543210', responsibleStaffId: actor.id, dueDate: '2099-12-01', remarks: 'Store credit pending pickup', employeeId: '101' };
  const entries = [{ billId: bill.id, creditPaise: bill.amount_paise! }];
  const saved = demoApproval(local, actor, normalizeApprovalRequest({ action: 'save_request', requestId: crypto.randomUUID(), kind: 'credit', details, entries }));
  assert.equal(saved.bills[0].settlement!.kind, 'credit');
  assert.equal(saved.bills[0].settlement!.recorded_by, actor.id);
  assert.throws(() => demoApproval(local, cashier, normalizeApprovalRequest({ action: 'save_request', requestId: crypto.randomUUID(), kind: 'credit', details, entries })), /Advisor draft required/);
 }
});

test('customer phone extraction excludes dealer and insurer contacts and rejects ambiguity',()=>{
 assert.equal(customerContact('Dealer Mobile: 9999999999\nDetails of Receiver (Billed To): Insurer\nMobile: 8888888888\nDetails of Consignee (Shipped To): Customer\nMobile: 9876543210\nPlace of Supply: Kerala'),'+919876543210');
 assert.equal(customerContact('Dealer Mobile: 9999999999'),'');
 assert.equal(customerContact('Details of Consignee (Shipped To): Customer\nMobile: 9876543210\nPhone: 9876543211\nPlace of Supply: Kerala'),'');
});

test('approved PDF isolates invoice pages and adds a stamp without covering invoice content',async()=>{
 const source=await PDFDocument.create();const font=await source.embedFont(StandardFonts.Helvetica);
 for(const text of ['Other customer','Approved invoice','Third customer'])source.addPage([500,700]).drawText(text,{font,size:14,x:20,y:650});
 const original=await source.save();
 const output=await approvedPdf(original,2,2,{name:'Meera Menon',at:'2026-11-28T10:00:00Z',number:12,revoked:false});
 const doc=await PDFDocument.load(output);
 assert.equal(doc.getPageCount(),1);assert.equal(doc.getPages()[0].getHeight(),792);
 assert.equal((await PDFDocument.load(original)).getPageCount(),3);
 await assert.rejects(approvedPdf(original,0,1,{name:'TL',at:new Date().toISOString(),number:1,revoked:false}),/page range/);
});

test('credit names the employee who answers for the money; insurance does not', () => {
  const data = fixtureSnapshot(); data.payments = [];
  const actor = data.staff.find(p => p.role === 'service_advisor')!, tl = data.staff.find(p => p.role === 'team_leader')!;
  data.bills = [{ ...data.bills[0], uploaded_by: actor.id, approval_status: 'pending', approved_by: null, approved_at: null, settlement: undefined }];
  const id = data.bills[0].id, base = { insurer: 'X', contactPerson: 'Customer', contactNumber: '+919876543210', responsibleStaffId: actor.id, dueDate: '2099-12-01', remarks: 'ok' };
  const run = (who: typeof actor, from: typeof data, action: string, extra = {}, kind = 'credit') => demoApproval(from, who, normalizeApprovalRequest({ action, requestId: crypto.randomUUID(), kind,
    settlementId: from.bills[0].settlement?.id, revision: from.bills[0].settlement?.revision, entries: [kind === 'credit' ? { billId: id, creditPaise: 100 } : { billId: id, insurerPaise: 100 }], details: { ...base, ...extra } }));
  const send = (extra: object, kind?: string) => run(actor, run(actor, data, 'save_request', extra, kind), 'submit_request', extra, kind).bills[0].settlement!.details;
  assert.throws(() => send({}), /Nippon employee ID/); assert.throws(() => send({ employeeId: '1700140', employeeName: 'A' }), /login number/); assert.throws(() => send({ employeeId: '999' }), /not on the list/);
  assert.equal(send({ employeeId: 'imr 101', employeeName: 'Forged' }).employeeName, 'Demo Trainee');
  const typed = send({ employeeId: '999', employeeName: 'New Joiner', employeeListed: true }); assert.equal(typed.employeeListed, false); assert.equal(typed.employeeName, 'New Joiner');
  assert.equal(send({ employeeId: '101' }, 'insurance').employeeListed, undefined);
  const sent = run(actor, run(actor, data, 'save_request', { employeeId: '101' }), 'submit_request');
  assert.equal(run(tl, sent, 'approve_request', { employeeId: '101' }).bills[0].settlement!.details.employeeName, 'Demo Manager');
});

test('credit requests for one customer sit together; insurance and other customers do not', () => {
  const base = fixtureSnapshot().bills[0];
  const one = (n: number, kind: 'credit' | 'insurance', customer_id: string | undefined, extra = {}) => ({ ...base, id: 'b' + n, customer_id, settlement: { id: 's' + n, number: n, kind, details: {} } as never, ...extra });
  const numbers = (list: ReturnType<typeof one>[]) => groupCreditCases(list).map(g => g.map(b => b.settlement!.number));
  assert.deepEqual(numbers([one(1, 'credit', 'A'), one(2, 'credit', 'B'), one(3, 'credit', 'A', { vehicle_no_display: 'KL 01 ZZ 9999' }), one(4, 'insurance', 'A'), one(5, 'insurance', 'A')]), [[1, 3], [2], [4], [5]]);
  const unknown = { customer_reference: null, customer_name: '', vin: '', vehicle_no_display: '' };
  assert.deepEqual(numbers([one(6, 'credit', undefined, unknown), one(7, 'credit', undefined, unknown)]), [[6], [7]], 'bills with no customer are never put together');
  assert.deepEqual(numbers([one(8, 'credit', 'C', { customer_name: 'Same Name' }), one(9, 'credit', 'D', { customer_name: 'Same Name' })]), [[8], [9]], 'a shared name is not enough');
});

test('settled requests without a receipt come first, then the latest receipt', () => {
  const base = fixtureSnapshot().bills[0];
  const one = (n: number, receipt_number: number | null, customer_id = 'c' + n) => ({ ...base, id: 'b' + n, customer_id, settlement: { id: 's' + n, number: n, kind: 'credit', receipt_number, details: {} } as never });
  const numbers = (list: ReturnType<typeof one>[]) => groupCreditCases([...list].sort(byReceipt)).map(g => g.map(b => b.settlement!.number));
  assert.deepEqual(numbers([one(38, 19), one(37, 20), one(32, 12), one(44, null), one(21, 22), one(45, null)]), [[45], [44], [21], [37], [38], [32]]);
  assert.deepEqual(numbers([one(9, 30), one(5, 3, 'A'), one(4, null, 'A')]), [[4, 5], [9]], 'a customer still owed a receipt goes to the top as one card');
  assert.deepEqual(numbers([one(9, 30), one(5, 3, 'A'), one(4, 31, 'A')]), [[4, 5], [9]], 'otherwise the card sits by its latest receipt');
});

test('a BP Manager approves requests made of BP bills only, and the stamp carries their title', () => {
 const base=fixtureSnapshot(); base.payments=[]; base.bills=[{...base.bills[0],approval_status:'pending',approved_by:null,approved_at:null}];
 const person=(role: string)=>base.staff.find(p=>p.role===role)!;
 const plain=person('bp_team_leader'), bpm={...plain,id:'bpm',full_name:'BP Head',manager:true}, sm={...person('team_leader'),id:'sm',full_name:'Service Head',manager:true}, gm={...person('team_leader'),id:'gm',full_name:'General Head',general_manager:true};
 base.staff.push(bpm,sm,gm);
 const run=(uploader: typeof plain, approver: typeof plain)=>{
  let data=structuredClone(base); data.bills[0].uploaded_by=uploader.id; const id=data.bills[0].id;
  const details={insurer:'Insurance Ltd',contactPerson:'Desk',contactNumber:'+919876543210',responsibleStaffId:uploader.id,dueDate:'2099-12-01'}, entries=[{billId:id,insurerPaise:1800000}];
  const act=(actor: typeof plain, action: string, extra: Record<string, unknown>={})=>{ const s=data.bills[0].settlement; data=demoApproval(data,actor,normalizeApprovalRequest({action,requestId:crypto.randomUUID(),settlementId:s?.id,revision:s?.revision,...extra})); };
  act(uploader,'save_request',{kind:'insurance',details,entries}); act(uploader,'submit_request'); act(approver,'approve_request',{kind:'insurance',details,entries});
  return data.bills[0].settlement!.approved_title;
 };
 assert.equal(run(person('service_advisor_bp'),bpm),'BP Manager'); assert.equal(run(person('service_advisor_bp'),sm),'Service Manager'); assert.equal(run(person('service_advisor'),sm),'Service Manager');
 for (const role of ['service_advisor','service_advisor_bp','accessories','counter_sale']) assert.equal(run(person(role),gm),'General Manager',role);
 assert.throws(()=>run(person('service_advisor'),bpm),/Team Leader required/); assert.throws(()=>run(person('service_advisor_bp'),plain),/Team Leader required/);
});

test('unpaid credit is totalled per responsible employee, and the entries add up to the whole list', () => {
 const [bill]=fixtureSnapshot().bills; let n=0;
 const item=(owed: number, details: Record<string, unknown>, kind='credit', late=false)=>({...bill,id:'b'+ ++n,amount_paise:owed,late,settlement:{id:'s'+n,number:n,kind,details,revoked:false,created_at:'',recorded_by:null,state:'approved'}}) as unknown as typeof bill & { late: boolean };
 const anil={employeeId:'159',employeeName:'Anil',employeeDepartment:'Service',employeeBranch:'Pala',employeeListed:true};
 const cases=[item(100,anil),item(900,{}),item(500,{employeeId:'IMR10',employeeName:'Binu',employeeListed:false}),item(600,{...anil,employeeId:' 159 '},'credit',true),item(5000,{insurer:'X'},'insurance')];
 const people=creditByPerson(cases,b=>b.amount_paise!,b=>(b as typeof cases[number]).late);
 assert.deepEqual(people.map(p=>[p.id,p.name,p.requests,p.outstanding,p.overdue,p.listed]),[['159','Anil',2,700,600,true],['IMR10','Binu',1,500,0,false],['','No employee ID recorded',1,900,0,true]]);
 assert.equal(people[0].place,'Service · Pala'); assert.equal(people.reduce((sum,p)=>sum+p.outstanding,0),2100);
 assert.deepEqual(creditByPerson([cases[4]],b=>b.amount_paise!,()=>false),[]);
});
