// Bill cancellation against the real migrations, in an isolated in-process PostgreSQL.
// Set PGLITE_PATH to an installed @electric-sql/pglite package.
import assert from "node:assert/strict";
import { randomUUID, createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { pathToFileURL } from "node:url";
const at = file => process.env.PGLITE_PATH ? pathToFileURL(process.env.PGLITE_PATH + "/dist/" + file).href : "@electric-sql/pglite" + (file === "index.js" ? "" : "/contrib/pg_trgm");
const { PGlite } = await import(at("index.js"));
const { pg_trgm } = await import(at("contrib/pg_trgm.js"));
const db = new PGlite({ extensions: { pg_trgm } });
await db.exec(`create role anon; create role authenticated; create role service_role bypassrls;
create schema auth; create table auth.users(id uuid primary key);
create function auth.uid() returns uuid language sql stable as $$ select null::uuid $$;
create schema storage;
create table storage.buckets(id text primary key,name text,public boolean,file_size_limit bigint,allowed_mime_types text[]);
create table storage.objects(id uuid primary key default gen_random_uuid(),bucket_id text,name text);
alter table storage.objects enable row level security;
create function storage.foldername(text) returns text[] language sql as $$ select string_to_array($1,'/') $$;
create publication supabase_realtime;`);
for (const file of readdirSync("supabase/migrations").sort()) if (file.endsWith(".sql")) await db.exec(readFileSync("supabase/migrations/" + file, "utf8"));

const one = async (sql, args = []) => (await db.query(sql, args)).rows[0];
const branches = {}, staff = {};
for (const code of ["AAA1", "BBB1"]) branches[code] = (await one("insert into branches(code,name) values($1,$1) returning id", [code])).id;
async function person(key, role, branch, extra = "") {
  staff[key] = (await one(`insert into profiles(staff_id,full_name,role,must_change_password,branch_id${extra && ",can_approve"}) values('u_'||lower($1),$1,$2,false,$3${extra && "," + extra}) returning id`, [key, role, branch && branches[branch]])).id;
}
await person("admin", "super_admin", null);
for (const [key, role] of [["tl", "team_leader"], ["bptl", "bp_team_leader"], ["sa", "service_advisor"], ["bp", "service_advisor_bp"], ["cs", "counter_sale"], ["acc1", "accessories"], ["acc2", "accessories"], ["cashier", "cashier"], ["guard", "security"], ["accounts", "accounts_head"]]) await person(key, role, "AAA1");
await person("oversight", "team_leader", "AAA1", "false");
for (const [key, role] of [["tlB", "team_leader"], ["bpB", "service_advisor_bp"], ["accB", "accessories"]]) await person(key, role, "BBB1");

let serial = 0;
async function draft(by, { customer, amount = 100000, vehicle = "KL01AB1234", reference, vin = "" } = {}) {
  const upload = randomUUID(), id = randomUUID(); serial++;
  await db.query("insert into uploads(id,uploaded_by,storage_path,original_filename,status,file_hash) values($1,$2,$1::uuid::text,'t.pdf','review',$3)", [upload, staff[by], createHash("sha256").update(id).digest("hex")]);
  await db.query(`insert into bills(id,upload_id,uploaded_by,page_from,page_to,connection_key,connection_key_type,customer_reference,customer_name,vehicle_no_display,invoice_reference,invoice_date,amount_paise,payment_route,vin)
    values($1,$2,$3,1,1,'x','reference',$4,'Test Customer',$5,$6,'2026-12-20',$7,'ordinary',$8)`, [id, upload, staff[by], customer === undefined ? "C" + serial : customer, vehicle, reference ?? "INV-" + serial, amount, vin]);
  return { id, upload, by, amount };
}
const confirm = (b, { others = { hasOtherBills: false }, replacements = {} } = {}) => db.query("select app_confirm_upload($1,$2,$3,$4,false,$5,$6)",
  [staff[b.by], b.upload, "{}", JSON.stringify({ [b.id]: { skipWhatsApp: true, phone: null } }), JSON.stringify({ [b.id]: others }), replacements && JSON.stringify(replacements)]);
const submit = async (by, options = {}, rest) => { const b = await draft(by, options); await confirm(b, rest); return b; };
const cancel = (who, b, reason = "Wrong invoice") => db.query("select app_cancel_bill($1,$2,$3)", [staff[who], b.id, reason]);
const row = b => one("select * from bills where id=$1", [b.id]);
const snapshot = async who => (await one("select app_desk_snapshot($1) s", [staff[who]])).s;
const seen = async (who, b) => (await snapshot(who)).bills.find(x => x.id === b.id);
const collect = (bills, who = "cashier", payer = "customer") => db.query("select app_settle_bills($1,$2,$3)", [staff[who], randomUUID(), JSON.stringify({ action: "collect_batch", payer, details: {}, entries: bills.map(b => ({ billId: b.id, amountPaise: b.amount, method: "Cash", transactionId: null })) })]);
const issue = async b => { const id = randomUUID(), hash = createHash("sha256").update(id).digest("hex"); return { hash, ...(await one("select app_issue_gate_pass($1,$2,'+919876543210',$3,$4,'[]') r", [staff.cashier, b.id, id, hash])).r }; };
const check = async (pass, exit = false) => (await one("select app_check_gate_pass($1,$2,$3) r", [staff.guard, pass.hash, exit])).r;
const request = (who, payload) => db.query("select app_approval_action($1,$2,$3)", [staff[who], randomUUID(), JSON.stringify(payload)]);
const details = { contactPerson: "A", contactNumber: "9876543210", dueDate: "2099-01-01", remarks: "ok", employeeId: "159" };
await db.query("insert into employees(id,name,department,branch) values('159','Listed Person','Service','Pala'),('10','Plain Ten','Sales','Pala'),('IMR10','Imr Ten','Sales','Kottayam')");
const credit = async (bills, extra = {}) => request(bills[0].by, { action: "save_request", kind: "credit", details: { ...details, responsibleStaffId: staff[bills[0].by] }, entries: bills.map(b => ({ billId: b.id, creditPaise: b.amount })), ...extra });
const caseOf = async b => one("select s.* from settlement_cases s join bills b on b.settlement_id=s.id where b.id=$1", [b.id]);
const step = async (who, action, b, extra = {}) => { const s = await caseOf(b); return request(who, { action, settlementId: s.id, revision: s.revision, ...extra }); };
let passed = 0; const only = process.argv[2];
async function check_(name, run) { if (only && !name.includes(only)) return; try { await run(); passed++; console.log("ok  ", name); } catch (e) { console.log("FAIL", name, "\n    ", e.message); process.exitCode = 1; } }

await check_("each department has its own canceller, and nobody else can", async () => {
  await db.query("select app_set_accessories_canceller($1,$2,true)", [staff.admin, staff.acc1]);
  const everyone = ["tl", "oversight", "bptl", "sa", "bp", "cs", "acc1", "acc2", "cashier", "accounts", "admin", "tlB", "accB"];
  for (const [by, allowed] of [["sa", "tl"], ["cs", "tl"], ["bp", "bptl"], ["acc2", "acc1"], ["acc1", "acc1"]]) {
    const b = await submit(by);
    for (const who of everyone.filter(x => x !== allowed)) await assert.rejects(cancel(who, b), /not authorised|not found in your branch|cancels this one|can cancel this/, `${who} must not cancel ${by}`);
    assert.equal((await row(b)).cancelled_at, null);
    await cancel(allowed, b);
    const after = await row(b);
    assert.ok(after.cancelled_at); assert.equal(after.cancelled_by, staff[allowed]); assert.equal(after.cancellation_reason, "Wrong invoice");
    assert.equal((await one("select count(*)::int n from audit_events where bill_id=$1 and action='bill_cancelled'", [b.id])).n, 1);
    await assert.rejects(cancel(allowed, b), /already cancelled/);
  }
});
await check_("BP bill moves to the Team Leader while other departments' bills are live, and back", async () => {
  const bp = await submit("bp", { customer: "MIX" }), sa = await submit("sa", { customer: "MIX", amount: 5000 });
  assert.equal((await seen("bptl", bp)).cancel_by, "team_leader"); assert.equal((await seen("tl", bp)).cancel_by, "team_leader");
  await assert.rejects(cancel("bptl", bp), /Only the approving Team Leader/);
  await cancel("tl", sa);
  assert.equal((await seen("bptl", bp)).cancel_by, "bp_team_leader"); assert.equal(await seen("tl", bp), undefined);
  await assert.rejects(cancel("tl", bp), /only has BP bills/);
  const elsewhere = await submit("sa", { customer: "MIX", vehicle: "KL99ZZ9999", amount: 7000 });
  assert.equal((await seen("bptl", bp)).cancel_by, "bp_team_leader", "another vehicle does not count"); assert.ok(elsewhere);
  await cancel("bptl", bp);
});
await check_("a branch without a BP Team Leader falls back to its approving Team Leader", async () => {
  const b = await submit("bpB"); assert.equal((await seen("tlB", b)).cancel_by, "team_leader"); await assert.rejects(cancel("tl", b), /branch/); await cancel("tlB", b);
});
await check_("who sees which bills", async () => {
  const mine = await submit("acc1"), theirs = await submit("acc2"), counter = await submit("cs"), pending = await draft("acc2");
  assert.ok(await seen("acc1", theirs)); assert.equal(await seen("acc1", pending), undefined, "colleague's draft stays private");
  assert.equal(await seen("acc2", mine), undefined, "no power, no extra visibility"); assert.equal(await seen("acc1", counter), undefined);
  assert.ok(await seen("tl", counter)); assert.equal(await seen("oversight", counter), undefined); assert.equal(await seen("tl", theirs), undefined); assert.equal(await seen("tlB", counter), undefined);
});
await check_("one accessories canceller per branch, admin only, cleared with the role or login", async () => {
  const set = (who, target, on) => db.query("select app_set_accessories_canceller($1,$2,$3)", [staff[who], staff[target], on]);
  const has = async key => (await one("select can_cancel_accessories c from profiles where id=$1", [staff[key]])).c;
  await set("admin", "acc1", true);
  await assert.rejects(set("admin", "acc2", true), /acc1 already cancels/); await assert.rejects(set("tl", "acc2", true), /Super admin/); await assert.rejects(set("admin", "sa", true), /active accessories/);
  await set("admin", "accB", true); assert.ok(await has("accB"), "another branch has its own");
  await db.query("update profiles set active=false where id=$1", [staff.acc1]); assert.equal(await has("acc1"), false);
  await db.query("update profiles set active=true where id=$1", [staff.acc1]); await set("admin", "acc2", true);
  await db.query("update profiles set role='service_advisor' where id=$1", [staff.acc2]); assert.equal(await has("acc2"), false);
  await db.query("update profiles set role='accessories' where id=$1", [staff.acc2]);
  const b = await submit("acc2"); await assert.rejects(cancel("acc1", b), /not authorised/); await set("admin", "acc1", true); await cancel("acc1", b);
});
await check_("full path: invoice, replace, cancel, pay the new one, gate pass, exit", async () => {
  const old = await submit("sa", { customer: "PATH" }), next = await draft("sa", { customer: "PATH" });
  await assert.rejects(confirm(next), /Say whether .* replaces it/);
  await assert.rejects(confirm(next, { replacements: { [next.id]: randomUUID() } }), /has changed/);
  await confirm(next, { replacements: { [next.id]: old.id } });
  assert.equal((await seen("tl", old)).replaced_by.id, next.id); assert.equal((await seen("sa", next)).replaces.id, old.id); assert.equal((await seen("sa", next)).replaces.cancelled, false);
  assert.equal((await row(old)).cancelled_at, null, "never cancelled automatically");
  await collect([next]);
  assert.match((await issue(next)).error, /not cleared/, "the old bill still blocks release until someone decides");
  await cancel("tl", old, "Replaced");
  await assert.rejects(collect([old]), /was cancelled/); await assert.rejects(db.query("select app_desk_action($1,'approve',$2)", [staff.cashier, old.id]), /was cancelled/); await assert.rejects(db.query("select app_desk_action($1,'collect',$2,'','Cash')", [staff.cashier, old.id]), /was cancelled/);
  await assert.rejects(credit([old]), /available invoices/); assert.match((await issue(old)).error, /was cancelled/);
  const pass = await issue(next); assert.equal(pass.status, "Valid"); assert.deepEqual(pass.documents.map(d => d.billId), [next.id]);
  assert.equal((await check(pass, true)).confirmed, true);
  await assert.rejects(cancel("tl", next), /already left/);
});
await check_("separate bill, older tab, and keeping both", async () => {
  const a = await submit("sa", { customer: "KEEP" }), b = await draft("sa", { customer: "KEEP" });
  await confirm(b, { replacements: { [b.id]: false } }); assert.equal((await row(b)).replaces_bill_id, null);
  const c = await draft("sa", { customer: "KEEP" }); await confirm(c, { replacements: null }); assert.equal((await row(c)).replaces_bill_id, null, "a tab from before this change still submits");
  const d = await draft("sa", { customer: "KEEP" }); await confirm(d, { replacements: { [d.id]: a.id } });
  await assert.rejects(db.query("select app_keep_bill($1,$2)", [staff.bptl, a.id]), /Only the approving Team Leader/);
  await db.query("select app_keep_bill($1,$2)", [staff.tl, a.id]); assert.equal((await row(d)).replaces_bill_id, null); assert.equal((await row(a)).cancelled_at, null);
  await assert.rejects(db.query("select app_keep_bill($1,$2)", [staff.tl, a.id]), /No cancellation request/);
  const e = await draft("sa", { customer: "KEEP", amount: 99999 }); await confirm(e);
});
await check_("collected money blocks cancelling until it is reversed", async () => {
  const b = await submit("sa"); await collect([b]);
  await assert.rejects(cancel("tl", b), /Money has been collected/);
  const p = await one("select id from payments where bill_id=$1", [b.id]); await db.query("select app_desk_action($1,'reverse',$2,'Wrong bill')", [staff.admin, p.id]);
  await cancel("tl", b);
  const again = await submit("sa", { reference: (await row(b)).invoice_reference }); await collect([again]);
  assert.equal((await row(again)).status, "paid", "the freed invoice number can be paid again");
});
await check_("single credit request: cancelling closes it and revokes the gate pass", async () => {
  const b = await submit("sa"); await credit([b]); await step("sa", "submit_request", b);
  await step("tl", "approve_request", b, { kind: "credit", details: { ...details, responsibleStaffId: staff.sa }, entries: [{ billId: b.id, creditPaise: b.amount }] }); await step("cashier", "acknowledge_request", b);
  const pass = await issue(b); assert.equal(pass.status, "Valid");
  await cancel("tl", b); assert.equal((await caseOf(b)).state, "revoked"); assert.equal((await caseOf(b)).revoked, true); assert.equal((await check(pass)).status, "Revoked");
});
await check_("BP Team Leader cancels a BP credit bill but still cannot approve one", async () => {
  const b = await submit("bp"); await credit([b]); await step("bp", "submit_request", b);
  await assert.rejects(step("bptl", "approve_request", b, { kind: "credit", details: { ...details, responsibleStaffId: staff.bp }, entries: [{ billId: b.id, creditPaise: b.amount }] }), /approval-authorized/);
  await cancel("bptl", b); assert.equal((await caseOf(b)).revoked, true);
});
await check_("shared request: reject, advisor removes the wrong bill, others carry on", async () => {
  const wrong = await submit("sa", { customer: "SHARE" }), good = await submit("sa", { customer: "SHARE", amount: 20000 });
  await credit([wrong, good]); await step("sa", "submit_request", good);
  await assert.rejects(cancel("tl", wrong), /shares a request/); await step("tl", "return_request", good, { reason: "Wrong bill on it" }); await assert.rejects(cancel("tl", wrong), /shares a request/);
  const s = await caseOf(good), stranger = await submit("sa", { customer: "SHARE", amount: 30000 });
  await assert.rejects(credit([good, stranger], { settlementId: s.id, revision: s.revision }), /selection is locked/, "still cannot add a bill");
  await credit([good], { settlementId: s.id, revision: s.revision });
  assert.equal((await row(wrong)).settlement_id, null); assert.equal((await row(wrong)).payment_route, "ordinary"); await cancel("tl", wrong); await cancel("tl", stranger);
  await step("sa", "submit_request", good);
  await assert.rejects(step("tl", "approve_request", good, { kind: "credit", details: { ...details, responsibleStaffId: staff.sa }, entries: [{ billId: wrong.id, creditPaise: 1 }] }), /locked/);
  await step("tl", "approve_request", good, { kind: "credit", details: { ...details, responsibleStaffId: staff.sa }, entries: [{ billId: good.id, creditPaise: good.amount }] }); await step("cashier", "acknowledge_request", good);
  assert.equal((await issue(good)).status, "Valid");
});
await check_("shared approved request needs the administrator to revoke it first", async () => {
  const a = await submit("sa", { customer: "APPR" }), b = await submit("sa", { customer: "APPR", amount: 20000 }); await credit([a, b]); await step("sa", "submit_request", a);
  await step("tl", "approve_request", a, { kind: "credit", details: { ...details, responsibleStaffId: staff.sa }, entries: [a, b].map(x => ({ billId: x.id, creditPaise: x.amount })) });
  await assert.rejects(cancel("tl", a), /administrator must revoke/);
  await db.query("select app_settle_bills($1,$2,$3)", [staff.admin, randomUUID(), JSON.stringify({ action: "revoke_settlement", settlementId: (await caseOf(a)).id, entries: [], payer: "customer", details: { remarks: "wrong" } })]);
  await cancel("tl", a); await credit([b]); assert.equal((await caseOf(b)).state, "draft");
});
await check_("waiting groups count only live bills, and a replacement takes the old bill's place", async () => {
  const two = { hasOtherBills: true, departments: ["service_advisor", "accessories"], totalCount: 2 };
  const old = await submit("sa", { customer: "GRP" }, { others: two }), next = await draft("sa", { customer: "GRP" });
  await confirm(next, { replacements: { [next.id]: old.id } });
  const status = async b => (await one("select g.status from bill_groups g join bills b on b.group_id=g.id where b.id=$1", [b.id]))?.status;
  assert.equal(await status(next), "waiting", "old and new are one invoice, accessories is still missing");
  await cancel("tl", old); const acc = await submit("acc2", { customer: "GRP", amount: 3000 }); assert.equal(await status(next), "complete");
  const after = await draft("sa", { customer: "GRP" }); await confirm(after, { others: two, replacements: { [after.id]: next.id } }); assert.equal(await status(after), "complete", "not left waiting for bills already in");
  await cancel("tl", next); await collect([after, acc]); assert.equal((await issue(after)).status, "Valid");
});
await check_("a cancelled bill frees its token, and its canceller's account can be deleted", async () => {
  const withToken = async () => { const b = await draft("sa"); await db.query("update bills set token_number='T7' where id=$1", [b.id]); return b; };
  const first = await withToken(), second = await withToken(); await confirm(first); await assert.rejects(confirm(second), /already assigned/); await cancel("tl", first); await confirm(second);
  await person("temp", "bp_team_leader", "BBB1"); const b = await submit("bpB"); await cancel("temp", b);
  await db.query("select app_delete_staff($1,$2)", [staff.admin, staff.temp]); const after = await row(b); assert.equal(after.cancelled_by, null); assert.ok(after.cancelled_at);
});
const chassis = n => "MBJTESTCAR" + String(n).padStart(7, "0"), refs = r => (r.blockers || []).map(b => b.id).sort();
await check_("a car with no plate gets one pass by chassis number, for one exit", async () => {
  const b = await submit("sa", { vehicle: "", vin: chassis(1) }), misread = await submit("acc1", { vehicle: "MV01\nGSJ26", vin: chassis(2) });
  assert.match((await issue(b)).error, /Payment not cleared/); await collect([b]); await collect([misread]);
  const pass = await issue(b); assert.equal(pass.status, "Valid"); assert.equal(pass.vehicle, chassis(1)); assert.equal(pass.vin, chassis(1));
  assert.equal((await issue(misread)).vehicle, chassis(2), "a job-card series is not shown as the plate");
  assert.equal((await check(pass, true)).confirmed, true); assert.equal((await check(pass)).status, "Already used"); assert.match((await issue(b)).error, /already covered/);
});
await check_("one chassis under two customer records: all bills must be cleared, and one pass covers them", async () => {
  const car = { vehicle: "", vin: chassis(3) }, tax = await submit("acc1", { ...car, customer: "REF3" }), acc = await submit("acc2", { ...car, customer: null });
  assert.notEqual((await row(tax)).customer_id, (await row(acc)).customer_id);
  await collect([acc]); assert.deepEqual(refs(await issue(acc)), [tax.id], "the unpaid bill on the same car blocks");
  await collect([tax]); const first = await issue(acc), again = await issue(tax);
  assert.equal(first.status, "Valid"); assert.equal(first.documents.length, 2); assert.equal(again.id, first.id, "no second pass for the same car");
  const late = await submit("sa", { ...car, customer: "REF3" }); assert.equal((await check(first)).status, "Payment not cleared");
  await collect([late]); const next = await issue(late); assert.equal(next.documents.length, 3); assert.equal((await check(first)).status, "Revoked");
  assert.equal((await one("select count(*)::int n from gate_passes where status='active' and vin=$1", [chassis(3)])).n, 1);
  assert.equal((await check(next, true)).confirmed, true); assert.match((await issue(acc)).error, /already covered/);
});
await check_("a plate on any bill for the car is used, and its plateless bills still count", async () => {
  const service = await submit("sa", { customer: "REF4", vehicle: "KL 07 CD 4321", vin: chassis(4) }), acc = await submit("acc1", { customer: null, vehicle: "", vin: chassis(4) });
  await collect([service]); assert.deepEqual(refs(await issue(service)), [acc.id]); await collect([acc]);
  const pass = await issue(acc); assert.equal(pass.vehicle, "KL07CD4321"); assert.equal((await issue(service)).id, pass.id);
});
await check_("other cars, other branches, counter sales and bills with neither number", async () => {
  const one_ = await submit("sa", { customer: "FLEET", vehicle: "", vin: chassis(5) }), other = await submit("sa", { customer: "FLEET", vehicle: "", vin: chassis(6), amount: 7000 }), far = await submit("accB", { customer: "FLEET", vehicle: "", vin: chassis(5) });
  await collect([one_]); const pass = await issue(one_); assert.equal(pass.status, "Valid"); assert.deepEqual(pass.documents.map(d => d.billId), [one_.id]); assert.ok(other && far);
  const sale = await submit("cs", { customer: "FLEET", vehicle: "", amount: 8000 }); await collect([sale]); const salePass = await issue(sale); assert.equal(salePass.vehicle, ""); assert.deepEqual(salePass.documents.map(d => d.billId), [sale.id]);
  const neither = await submit("sa", { vehicle: "" }); await collect([neither]); await assert.rejects(issue(neither), /no vehicle number and no chassis number/);
  await assert.rejects(issue(far), /from your branch/);
});
await check_("credit needs the employee responsible for the money, and the server decides who that is", async () => {
  const edit = (who, b, action, extra) => step(who, action, b, { kind: "credit", details: { ...details, responsibleStaffId: staff.sa, ...extra }, entries: [{ billId: b.id, creditPaise: b.amount }] });
  const saved = async b => (await caseOf(b)).details;
  const b = await draft("sa"); await credit([b], { details: { ...details, responsibleStaffId: staff.sa, employeeId: "" } });
  await assert.rejects(confirm(b), /Nippon employee ID of the person responsible/);
  await edit("sa", b, "save_request", { employeeId: "1700140", employeeName: "Someone" }); await assert.rejects(confirm(b), /login number/);
  await edit("sa", b, "save_request", { employeeId: "9999" }); await assert.rejects(confirm(b), /not on the list/);
  await edit("sa", b, "save_request", { employeeId: " imr-10 ", employeeName: "Forged", employeeListed: true });
  assert.deepEqual([(await saved(b)).employeeId, (await saved(b)).employeeName, (await saved(b)).employeeBranch], ["IMR10", "Imr Ten", "Kottayam"], "IMR10 is not 10, and the name comes from the list");
  await edit("sa", b, "save_request", { employeeId: "9999", employeeName: " New Joiner ", employeeListed: true });
  assert.deepEqual([(await saved(b)).employeeName, (await saved(b)).employeeListed], ["New Joiner", false], "a browser cannot claim an ID is listed");
  await confirm(b); assert.equal((await caseOf(b)).state, "pending");
  assert.equal((await snapshot("tl")).bills.find(x => x.id === b.id).settlement.details.employeeName, "New Joiner", "the Team Leader sees it");
  await assert.rejects(edit("tl", b, "approve_request", { employeeId: "" }), /Nippon employee ID/);
  await edit("tl", b, "approve_request", { employeeId: "159" });
  const done = await caseOf(b); assert.equal(done.state, "approved"); assert.equal(done.details.employeeName, "Listed Person"); assert.equal(done.approved_snapshot.details.employeeId, "159");
});
await check_("the person stays as sent when the list changes, and insurance needs no employee", async () => {
  const b = await draft("sa"); await credit([b]); await confirm(b);
  await db.query("update employees set name='Renamed' where id='159'");
  await step("tl", "approve_request", b, { kind: "credit", details: { ...details, responsibleStaffId: staff.sa }, entries: [{ billId: b.id, creditPaise: b.amount }] });
  assert.equal((await caseOf(b)).details.employeeName, "Listed Person"); await db.query("update employees set name='Listed Person' where id='159'");
  const i = await draft("sa"); await request("sa", { action: "save_request", kind: "insurance", details: { ...details, employeeId: "159", insurer: "X", responsibleStaffId: staff.sa }, entries: [{ billId: i.id, insurerPaise: 1000 }] }); await confirm(i);
  assert.equal((await caseOf(i)).state, "pending"); assert.equal((await caseOf(i)).details.employeeId, undefined);
});
await check_("a request sent before this change can be completed by the Team Leader", async () => {
  const b = await draft("sa"); await credit([b]); await confirm(b);
  await db.query("update settlement_cases set details=details-'employeeId'-'employeeName'-'employeeListed'-'employeeBranch'-'employeeDepartment' where id=$1", [(await caseOf(b)).id]);
  const approve = extra => step("tl", "approve_request", b, { kind: "credit", details: { ...details, responsibleStaffId: staff.sa, ...extra }, entries: [{ billId: b.id, creditPaise: b.amount }] });
  await assert.rejects(approve({ employeeId: undefined }), /Nippon employee ID/); await approve({}); assert.equal((await caseOf(b)).details.employeeName, "Listed Person");
});
await check_("one employee at a time, only for advisors and Team Leaders", async () => {
  const find = async (who, id) => (await one("select app_find_employee($1,$2) r", [staff[who], id])).r;
  assert.deepEqual(await find("sa", "159"), { id: "159", name: "Listed Person", department: "Service", branch: "Pala" });
  assert.equal(await find("tl", "404"), null); assert.equal(await find("acc1", ""), null);
  for (const who of ["cashier", "guard", "accounts"]) await assert.rejects(find(who, "159"), /Advisor or Team Leader/);
  for (const role of ["anon", "authenticated"]) { await db.exec("set role " + role); try { await assert.rejects(db.query("select * from employees"), /permission denied/); } finally { await db.exec("reset role"); } }
});
await check_("a cancelled bill's PDF can be submitted again, once, and a live one cannot", async () => {
  const hash = async (b, from) => { await db.query("update uploads set file_hash=(select file_hash from uploads where id=$2) where id=$1", [b.upload, from.upload]); return b; };
  const released = async b => (await one("select released_at from uploads where id=$1", [b.upload])).released_at;
  const first = await submit("sa", { reference: "SAME-1" }); assert.equal(await released(first), null);
  const early = await hash(await draft("sa", { reference: "OTHER-1" }), first); await assert.rejects(confirm(early), /uploads_confirmed_hash_unique/);
  await cancel("tl", first); assert.ok(await released(first));
  const again = await hash(await draft("sa", { reference: "SAME-1" }), first); await credit([again]); await confirm(again);
  assert.equal((await caseOf(again)).state, "pending"); assert.ok((await row(first)).cancelled_at, "the cancelled bill stays in the history");
  const third = await hash(await draft("bp", { reference: "OTHER-2" }), first); await assert.rejects(confirm(third), /uploads_confirmed_hash_unique/);
});
await check_("a PDF with two bills stays blocked until both are cancelled", async () => {
  const a = await draft("sa"), b = { ...a, id: randomUUID() };
  await db.query("insert into bills(id,upload_id,uploaded_by,page_from,page_to,connection_key,connection_key_type,customer_reference,customer_name,vehicle_no_display,invoice_reference,invoice_date,amount_paise,payment_route) select $1,upload_id,uploaded_by,2,2,connection_key,connection_key_type,customer_reference,customer_name,vehicle_no_display,'SECOND-'||invoice_reference,invoice_date,5000,payment_route from bills where id=$2", [b.id, a.id]);
  const each = v => JSON.stringify({ [a.id]: v, [b.id]: v });
  await db.query("select app_confirm_upload($1,$2,$3,$4,false,$5,$6)", [staff.sa, a.upload, "{}", each({ skipWhatsApp: true, phone: null }), each({ hasOtherBills: false }), "{}"]);
  const released = async () => (await one("select released_at from uploads where id=$1", [a.upload])).released_at;
  await cancel("tl", a); assert.equal(await released(), null); await cancel("tl", b); assert.ok(await released());
});
await check_("job cards, previews and unread files cannot be submitted; warranty and AMC notes can", async () => {
  const file = async (kind, billType, set = "") => { const b = await draft("sa"); await db.query("update bills set field_confidence=$2" + set + " where id=$1", [b.id, JSON.stringify({ document: { kind, billType } })]); return b; };
  const note = ", amount_paise=null, amount_evidence='No monetary total stated; covered by AMC.'";
  const live = async b => Boolean((await one("select confirmed_at from uploads where id=$1", [b.upload])).confirmed_at);
  for (const [b, message] of [
    [await file("unknown", "Job card", ", amount_paise=null, invoice_reference=null"), /job card/],
    [await file("unknown", "Preview invoice", ", invoice_reference=null"), /preview invoice/],
    [await file("unknown", "Unclassified document"), /not recognised/],
    [await file("invoice", "Service invoice", ", invoice_reference=' '"), /No invoice number/],
    [await file("invoice", "Service invoice", ", amount_paise=null"), /total could not be read/],
    [await file("amc_note", "AMC service note", ", amount_paise=null"), /total could not be read/],
  ]) { await assert.rejects(confirm(b), message); await assert.rejects(confirm(b, { replacements: null }), message); assert.equal(await live(b), false); }
  for (const b of [await file("invoice", "Service invoice"), await file("invoice", "Service invoice", ", amount_paise=0"), await file("amc_note", "AMC service note", note), await file("warranty_note", "Warranty repair note", note), await file("invoice", "Extended warranty · Toyota", note)]) { await confirm(b); assert.equal(await live(b), true); }
});
await check_("a Service Manager and a BP Manager approve and cancel within their own limits", async () => {
  const branch = (await one("insert into branches(code,name) values('CCC1','CCC1') returning id")).id;
  const account = async (key, role) => { staff[key] = (await one("select app_staff_account($1,'create_staff',null,$6,$2,$3,$4,null,$5) id", [staff.admin, "c_" + key.toLowerCase(), key, role, branch, "scrypt$32768$8$3$" + "0".repeat(32) + "$" + "0".repeat(128)])).id; };
  for (const [key, role] of [["cTl", "team_leader"], ["cBptl", "bp_team_leader"], ["cSm", "service_manager"], ["cBpm", "bp_manager"], ["cSa", "service_advisor"], ["cBp", "service_advisor_bp"], ["cAcc", "accessories"], ["cCash", "cashier"]]) await account(key, role);
  const profile = key => one("select role,manager,can_approve from profiles where id=$1", [staff[key]]);
  assert.deepEqual(await profile("cSm"), { role: "team_leader", manager: true, can_approve: true });
  assert.deepEqual(await profile("cBpm"), { role: "bp_team_leader", manager: true, can_approve: true });
  assert.equal((await profile("cTl")).manager, false); assert.equal((await profile("cBptl")).manager, false);
  for (const role of ["service_manager", "bp_manager"]) await assert.rejects(account("extra_" + role, role), /already has an active account of this manager type/);
  await assert.rejects(account("extra_tl", "team_leader"), /one_active_team_leader/);

  const pending = async by => { const b = await submit(by); await credit([b]); await step(by, "submit_request", b); return b; };
  const approval = async b => { const s = await caseOf(b); return { kind: "credit", details: s.details, entries: s.proposal }; };
  const approve = async (who, b) => step(who, "approve_request", b, await approval(b));
  // Any of the three settles a BP request; nobody else can, in this branch or another.
  for (const [who, title] of [["cTl", "Team Leader"], ["cSm", "Service Manager"], ["cBpm", "BP Manager"]]) {
    const b = await pending("cBp");
    for (const seer of ["cTl", "cSm", "cBpm"]) assert.equal((await seen(seer, b)).settlement.state, "pending", seer);
    for (const other of ["cBptl", "cBp", "cSa", "cCash", "tl", "tlB", "bptl", "oversight"]) await assert.rejects(approve(other, b), /required|not found/, other);
    const stale = await caseOf(b), form = await approval(b);
    await approve(who, b);
    const s = await caseOf(b); assert.equal(s.state, "approved"); assert.equal(s.approved_by, staff[who]); assert.equal(s.approved_title, title);
    for (const late of ["cTl", "cSm", "cBpm"]) { await assert.rejects(request(late, { action: "approve_request", settlementId: stale.id, revision: stale.revision, ...form }), /Request changed/); await assert.rejects(approve(late, b), /Pending request/); }
    await step(who, "add_followup", b, { followup: { contact: "A", note: "Called" } });
    await step("cCash", "acknowledge_request", b); await assert.rejects(step(who, "issue_receipt", b), /fully paid first/);
    await collect([b], "cCash"); await step(who, "issue_receipt", b);
    assert.ok((await caseOf(b)).receipt_number); assert.equal((await caseOf(b)).receipt_issued_by, staff[who]);
  }
  const back = await pending("cBp"); await assert.rejects(step("cBptl", "return_request", back, { reason: "no" }), /required/);
  await step("cBpm", "return_request", back, { reason: "Wrong date" }); assert.equal((await caseOf(back)).state, "returned");
  // The BP Manager never sees or touches another department's request; the Service Manager does.
  for (const by of ["cSa", "cAcc"]) {
    const b = await pending(by); assert.equal(await seen("cBpm", b), undefined);
    await assert.rejects(approve("cBpm", b), /Request not found/); await assert.rejects(step("cBpm", "return_request", b, { reason: "x" }), /Request not found/);
    await approve("cSm", b); assert.equal((await caseOf(b)).approved_title, "Service Manager");
    await assert.rejects(step("cBpm", "add_followup", b, { followup: { contact: "A", note: "x" } }), /Request not found/);
  }
  // Cancelling follows the matching leader.
  for (const [by, who, not] of [["cSa", "cSm", ["cBpm", "cBptl"]], ["cBp", "cBpm", ["cSm", "cTl"]], ["cBp", "cBptl", ["cSm"]]]) {
    const b = await submit(by); for (const other of not) await assert.rejects(cancel(other, b), /cancels this one|can cancel this/, other + " " + by);
    await cancel(who, b); assert.equal((await row(b)).cancelled_by, staff[who]);
  }
  const acc = await submit("cAcc"); for (const who of ["cSm", "cBpm"]) await assert.rejects(cancel(who, acc), /accessories person/);
  const mixed = await submit("cBp", { customer: "CMIX" }); await submit("cSa", { customer: "CMIX", amount: 5000 });
  await assert.rejects(cancel("cBpm", mixed), /Only the approving Team Leader/); await cancel("cSm", mixed);
  // Follow-up names and the employee list: the manager needs both, the BP Team Leader's view is unchanged.
  const names = async who => (await snapshot(who)).staff.map(p => p.id);
  assert.ok((await names("cBpm")).includes(staff.cSa)); assert.ok(!(await names("cBptl")).includes(staff.cSa));
  assert.equal((await one("select app_find_employee($1,'159') e", [staff.cBpm])).e.name, "Listed Person"); await assert.rejects(db.query("select app_find_employee($1,'159')", [staff.cBptl]), /required/);
  // Changing the account type gives and takes the power, and an oversight account becomes an approver.
  const change = (key, role) => db.query("select app_staff_account(actor=>$1,operation=>'change_role',target=>$2,role_name=>$3,branch_id=>null)", [staff.admin, staff[key], role]);
  const last = await pending("cBp"); await change("cBpm", "bp_team_leader"); assert.equal((await profile("cBpm")).manager, false);
  await assert.rejects(approve("cBpm", last), /required/); await change("cBpm", "bp_manager"); await approve("cBpm", last);
  await change("cSm", "cashier"); assert.deepEqual(await profile("cSm"), { role: "cashier", manager: false, can_approve: true });
  await db.query("select app_staff_account(actor=>$1,operation=>'toggle_staff',target=>$2,enabled=>false,branch_id=>null)", [staff.admin, staff.cBpm]); await account("cBpm2", "bp_manager");
  await assert.rejects(db.query("select app_staff_account(actor=>$1,operation=>'toggle_staff',target=>$2,enabled=>true,branch_id=>null)", [staff.admin, staff.cBpm]), /already has an active account/);
  // The service manager's slot does not take the Team Leader's, so a second oversight account can still be promoted.
  await db.query("update profiles set can_approve=false where id=$1", [staff.cTl]); await change("cTl", "service_manager"); assert.deepEqual(await profile("cTl"), { role: "team_leader", manager: true, can_approve: true });
  await assert.rejects(db.query("update profiles set manager=true where id=$1", [staff.cSa]), /profiles_manager_role/);
});
await check_("phone notifications reach exactly the people who can act", async () => {
  const branch = (await one("insert into branches(code,name) values('PPP1','PPP1') returning id")).id, other = (await one("insert into branches(code,name) values('PPP2','PPP2') returning id")).id;
  const account = async (key, role, at = branch) => { staff[key] = (await one("select app_staff_account($1,'create_staff',null,$6,$2,$3,$4,null,$5) id", [staff.admin, "p_" + key.toLowerCase(), key, role, at, "scrypt$32768$8$3$" + "0".repeat(32) + "$" + "0".repeat(128)])).id; };
  for (const [key, role] of [["pTl", "team_leader"], ["pSm", "service_manager"], ["pBpm", "bp_manager"], ["pBptl", "bp_team_leader"], ["pSa", "service_advisor"], ["pBp", "service_advisor_bp"], ["pAcc", "accessories"], ["pCs", "counter_sale"], ["pCash", "cashier"]]) await account(key, role);
  await account("qTl", "team_leader", other); await account("qSa", "service_advisor", other);
  const session = "a".repeat(64), url = key => "https://fcm.googleapis.com/" + key;
  const save = async (key, endpoint = url(key), hash = session) => (await one("select app_save_push($1,$2,$3,'k','a') ok", [staff[key], hash, endpoint])).ok;
  const everyone = ["pTl", "pSm", "pBpm", "pBptl", "qTl"];
  for (const key of everyone) assert.equal(await save(key), true, key);
  for (const key of ["pCash", "admin", "accounts"]) assert.equal(await save(key), false, key);
  // Advisors have phones too, and none of the leaders' alerts below may reach them.
  for (const key of ["pSa", "pBp", "pAcc", "pCs", "qSa"]) assert.equal(await save(key), true, key);
  await db.query("update profiles set can_cancel_accessories=true where id=$1", [staff.pAcc]);
  const names = phones => phones.map(p => p.endpoint.split("/").at(-1)).sort();
  const told = async b => { const s = await caseOf(b), r = (await one("select app_push_request($1) r", [s.id])).r; return r && { ...r, phones: names(r.phones) }; };
  const pending = async (by, amount = 100000) => { const b = await submit(by, { amount }); await credit([b]); return b; };
  for (const [by, who] of [["pSa", ["pSm", "pTl"]], ["pAcc", ["pSm", "pTl"]], ["pCs", ["pSm", "pTl"]], ["pBp", ["pBpm", "pSm", "pTl"]], ["qSa", ["qTl"]]]) {
    const b = await pending(by, 3226000); assert.equal(await told(b), null, "a draft tells nobody");
    await step(by, "submit_request", b);
    assert.deepEqual(await told(b), { kind: "credit", amount_paise: 3226000, by, bill_id: b.id, phones: who }, by);
    const leader = by === "qSa" ? "qTl" : "pSm"; await step(leader, "return_request", b, { reason: "x" }); assert.equal(await told(b), null, "a returned request tells nobody");
    const s = await caseOf(b); await step(by, "submit_request", b); assert.deepEqual((await told(b)).phones, who, "sent again"); assert.ok(s);
  }
  // Oversight, disabled and re-passworded accounts stop at once.
  const b = await pending("pBp"); await step("pBp", "submit_request", b);
  await db.query("update profiles set can_approve=false where id=$1", [staff.pTl]); assert.deepEqual((await told(b)).phones, ["pBpm", "pSm"]); assert.equal(await save("pTl"), false);
  await db.query("update profiles set can_approve=true where id=$1", [staff.pTl]); assert.deepEqual((await told(b)).phones, ["pBpm", "pSm"]); await save("pTl");
  await db.query("select app_staff_account(actor=>$1,operation=>'toggle_staff',target=>$2,enabled=>false,branch_id=>null)", [staff.admin, staff.pSm]); assert.deepEqual((await told(b)).phones, ["pBpm", "pTl"]);
  await db.query("select app_staff_account(actor=>$1,operation=>'toggle_staff',target=>$2,enabled=>true,branch_id=>null)", [staff.admin, staff.pSm]); assert.deepEqual((await told(b)).phones, ["pBpm", "pTl"], "not brought back silently"); await save("pSm");
  await db.query("select app_staff_account(actor=>$1,operation=>'reset_staff',target=>$2,new_hash=>$3,branch_id=>null)", [staff.admin, staff.pTl, "scrypt$32768$8$3$" + "1".repeat(32) + "$" + "1".repeat(128)]); assert.deepEqual((await told(b)).phones, ["pBpm", "pSm"]); await save("pTl");
  // A shared phone belongs to whoever used it last.
  await save("pSm", url("pTl")); assert.equal((await one("select staff_id from push_subscriptions where endpoint=$1", [url("pTl")])).staff_id, staff.pSm);
  assert.equal(await save("pCash", url("pTl")), false); assert.equal(await one("select 1 from push_subscriptions where endpoint=$1", [url("pTl")]), undefined); await save("pTl");
  for (let i = 0; i < 7; i++) await save("qTl", url("many" + i)); assert.equal((await one("select count(*)::int n from push_subscriptions where staff_id=$1", [staff.qTl])).n, 5);
  assert.ok(await one("select 1 from push_subscriptions where endpoint=$1", [url("many6")]));

  // A leader who also makes bills is not told about their own request, though the others are.
  await db.query("select app_set_makes_bills($1,$2,true)", [staff.admin, staff.pBpm]); staff.pSide = (await one("select id from profiles where bills_for=$1", [staff.pBpm])).id;
  const own = await pending("pSide"); await step("pSide", "submit_request", own); assert.deepEqual((await told(own)).phones, ["pSm", "pTl"]);

  // A replaced bill tells whoever cancels it.
  const replaced = async (by, options = {}) => { const customer = options.customer ?? "P" + by, old = await submit(by, { customer, amount: 777700 }); if (options.before) await options.before(customer); const next = await draft(by, { customer, amount: 777700 });
    const ask = async () => (await one("select app_push_cancellations($1) r", [next.upload])).r;
    await confirm(next, { replacements: { [next.id]: old.id } }); const [r, ...rest] = await ask(); assert.equal(rest.length, 0); assert.equal(r.bill_id, old.id); assert.equal(r.by, by); return { old, ask, phones: names(r.phones) }; };
  assert.deepEqual((await replaced("pSa")).phones, ["pSm", "pTl"]); assert.deepEqual((await replaced("pCs")).phones, ["pSm", "pTl"]);
  const bp = await replaced("pBp"); assert.deepEqual(bp.phones, ["pBpm", "pBptl"]);
  assert.deepEqual((await replaced("pBp", { customer: "PMIX", before: customer => submit("pSa", { customer, amount: 5000 }) })).phones, ["pSm", "pTl"]);
  assert.deepEqual((await replaced("pAcc")).phones, [], "an accessories bill is not a leader's to cancel");
  await cancel("pBptl", bp.old); assert.deepEqual(await bp.ask(), []);
  const plain = await submit("pSa"); assert.deepEqual((await one("select app_push_cancellations($1) r", [plain.upload])).r, []);
  await db.query("select app_set_makes_bills($1,$2,false)", [staff.admin, staff.pBpm]);
});
await check_("no function in the schema is open to the public API key", async () => {
  const open = (await db.query(`select p.oid::regprocedure::text f from pg_proc p where p.pronamespace='public'::regnamespace
    and not exists(select 1 from pg_depend d where d.objid=p.oid and d.deptype='e')
    and (has_function_privilege('anon',p.oid,'execute') or has_function_privilege('authenticated',p.oid,'execute')) order by 1`)).rows.map(r => r.f);
  assert.deepEqual(open, []);
});
await check_("the server role can still upload, group, release, cancel and issue passes", async () => {
  const waiting = { hasOtherBills: true, departments: ["service_advisor", "accessories"], totalCount: 2 };
  const a = await draft("sa", { customer: "ROLE" }), wrong = await draft("sa", { customer: "ROLE2" });
  await db.exec("set role service_role");
  try {
    await confirm(a, { others: waiting }); await confirm(wrong); await cancel("tl", wrong);
    const group = (await seen("sa", a)).group; assert.equal(group.status, "waiting");
    await db.query("select app_bill_group_release($1,$2,'No accessories after all')", [staff.sa, group.id]);
    await collect([a]); assert.equal((await issue(a)).status, "Valid");
  } finally { await db.exec("reset role"); }
});
await check_("only the server can call these functions", async () => {
  for (const f of ["app_cancel_bill(uuid,uuid,text)", "app_keep_bill(uuid,uuid)", "app_set_accessories_canceller(uuid,uuid,boolean)", "app_confirm_upload(uuid,uuid,jsonb,jsonb,boolean,jsonb,jsonb)", "bill_cancel_by(uuid)", "require_bill_canceller(uuid,uuid)", "replacement_matches(uuid)"])
    for (const role of ["anon", "authenticated"]) assert.equal((await one("select has_function_privilege($1,$2,'execute') p", [role, f])).p, false, role + " " + f);
  assert.equal((await one("select has_function_privilege('service_role','app_cancel_bill(uuid,uuid,text)','execute') p")).p, true);
});
await check_("a BP Manager who also bills has one login, and approves and cancels their own BP bills", async () => {
  const branch = (await one("insert into branches(code,name) values('DDD1','DDD1') returning id")).id, hash = "scrypt$32768$8$3$" + "0".repeat(32) + "$" + "0".repeat(128);
  for (const [key, role] of [["dTl", "team_leader"], ["dBpm", "bp_manager"], ["dBptl", "bp_team_leader"], ["dSa", "service_advisor"], ["dCash", "cashier"]]) staff[key] = (await one("select app_staff_account($1,'create_staff',null,$6,$2,$3,$4,null,$5) id", [staff.admin, "d_" + key.toLowerCase(), key, role, branch, hash])).id;
  const set = (who, target, on) => db.query("select app_set_makes_bills($1,$2,$3)", [staff[who], staff[target], on]);
  const side = () => one("select * from profiles where bills_for=$1", [staff.dBpm]);
  for (const who of ["dTl", "dBpm", "dSa"]) await assert.rejects(set(who, "dBpm", true), /Super admin role required/);
  for (const target of ["dTl", "dSa"]) await assert.rejects(set("admin", target, true), /active BP Team Leader or BP Manager/);
  assert.equal(await side(), undefined);
  await set("admin", "dBpm", true); const made = await side(); staff.dSide = made.id;
  assert.deepEqual([made.role, made.active, made.full_name, made.branch_id, made.staff_id], ["service_advisor_bp", true, "dBpm", branch, "d_dbpm_bills"]);
  // One password only: the hidden profile can never be given one.
  await assert.rejects(db.query("insert into staff_credentials(staff_id,password_hash) values($1,$2)", [made.id, hash]), /no password/);
  await assert.rejects(db.query("select app_staff_account($1,'reset_staff',$2,$3,null,null,null,null,null)", [staff.admin, made.id, hash]), /no password/);

  // The manager account itself still cannot bill; the other side bills like any BP advisor and cannot approve.
  const pending = async () => { const b = await submit("dSide"); await credit([b]); await step("dSide", "submit_request", b); return b; };
  const form = async b => { const s = await caseOf(b); return { kind: "credit", details: s.details, entries: s.proposal }; };
  const own = await pending(); assert.ok(await seen("dSide", own)); assert.equal((await seen("dBpm", own)).cancel_by, "bp_team_leader");
  await assert.rejects(step("dSide", "approve_request", own, await form(own)), /required/); await assert.rejects(cancel("dSide", own), /not authorised/);
  await step("dBpm", "approve_request", own, await form(own));
  const s = await caseOf(own); assert.deepEqual([s.state, s.approved_by, s.recorded_by, s.approved_title], ["approved", staff.dBpm, made.id, "BP Manager"]);
  await step("dCash", "acknowledge_request", own); await collect([own], "dCash"); await step("dBpm", "issue_receipt", own); assert.ok((await caseOf(own)).receipt_number);
  const wrong = await submit("dSide"); await cancel("dBpm", wrong); assert.equal((await row(wrong)).cancelled_by, staff.dBpm);
  const other = await pending(); await step("dTl", "approve_request", other, await form(other)); assert.equal((await caseOf(other)).approved_title, "Team Leader");

  // It follows the account: disabled, unticked or moved to another role it stops; ticked again, it is the same profile.
  const toggle = on => db.query("select app_staff_account($1,'toggle_staff',$2,null,null,null,null,$3,null)", [staff.admin, staff.dBpm, on]);
  const active = async () => (await side()).active;
  await toggle(false); assert.equal(await active(), false); await assert.rejects(snapshot("dSide"), /Active staff login/); await toggle(true); assert.equal(await active(), true);
  await set("admin", "dBpm", false); assert.equal(await active(), false); assert.ok(await seen("dBpm", own)); await set("admin", "dBpm", true); assert.equal((await side()).id, made.id); assert.equal(await active(), true);
  const role = name => db.query("select app_staff_account($1,'change_role',$2,null,null,null,$3,null,null)", [staff.admin, staff.dBpm, name]);
  await role("cashier"); assert.equal(await active(), false); await role("bp_manager"); assert.equal(await active(), true);
  // Signing out everywhere covers both sides, because the session is always the account's own.
  await db.query("insert into staff_sessions(token_hash,staff_id,as_biller) values($1,$2,true)", ["e".repeat(64), staff.dBpm]);
  await db.query("select app_staff_account($1,'reset_staff',$2,$3,null,null,null,null,null)", [staff.admin, staff.dBpm, hash.replace("$0", "$1")]);
  assert.equal((await one("select count(*)::int n from staff_sessions where staff_id=$1", [staff.dBpm])).n, 0);
  for (const who of ["anon", "authenticated"]) assert.equal((await one("select has_function_privilege($1,'app_set_makes_bills(uuid,uuid,boolean)','execute') p", [who])).p, false);
  assert.equal((await one("select count(*)::int n from profiles where makes_bills and id<>$1", [staff.dBpm])).n, 0);
});
await check_("a BP Team Leader who also bills cancels their own BP bills but never approves credit", async () => {
  const branch = (await one("insert into branches(code,name) values('KKK1','KKK1') returning id")).id, hash = "scrypt$32768$8$3$" + "0".repeat(32) + "$" + "0".repeat(128);
  for (const [key, role] of [["kBptl", "bp_team_leader"], ["kSaBp", "service_advisor_bp"], ["kCash", "cashier"]]) staff[key] = (await one("select app_staff_account($1,'create_staff',null,$6,$2,$3,$4,null,$5) id", [staff.admin, "k_" + key.toLowerCase(), key, role, branch, hash])).id;
  const set = on => db.query("select app_set_makes_bills($1,$2,$3)", [staff.admin, staff.kBptl, on]), side = () => one("select * from profiles where bills_for=$1", [staff.kBptl]);
  await assert.rejects(submit("kBptl")); await set(true); const made = await side(); staff.kSide = made.id;
  assert.deepEqual([made.role, made.active, made.branch_id, made.manager], ["service_advisor_bp", true, branch, false]);
  // Bills go to the cashier as usual; a wrong one, theirs or their advisor's, they cancel themselves.
  const good = await submit("kSide"); await collect([good], "kCash"); assert.equal((await row(good)).status, "paid");
  for (const who of ["kSide", "kSaBp"]) { const wrong = await submit(who); assert.equal((await seen("kBptl", wrong)).cancel_by, "bp_team_leader"); await cancel("kBptl", wrong); assert.equal((await row(wrong)).cancelled_by, staff.kBptl); }
  await assert.rejects(cancel("kSide", await submit("kSide")), /not authorised/);
  const b = await submit("kSide"); await credit([b]); await step("kSide", "submit_request", b); const s = await caseOf(b), form = { kind: "credit", details: s.details, entries: s.proposal };
  for (const who of ["kBptl", "kSide"]) await assert.rejects(step(who, "approve_request", b, form), /required/);
  assert.equal((await caseOf(b)).state, "pending");
  // Made a BP Manager and back, it is the same billing profile; moved to another job, billing stops.
  const role = name => db.query("select app_staff_account($1,'change_role',$2,null,null,null,$3,null,null)", [staff.admin, staff.kBptl, name]);
  for (const [name, on] of [["bp_manager", true], ["bp_team_leader", true], ["cashier", false], ["bp_team_leader", true]]) { await role(name); const now = await side(); assert.deepEqual([now.id, now.active], [made.id, on], name); }
  await set(false); assert.equal((await side()).active, false); await assert.rejects(snapshot("kSide"), /Active staff login/); assert.ok(await seen("kBptl", good));
});
await check_("card payments need a slip number, split with other methods, and never come from an insurer", async () => {
  const pay = (bill, lines, who = "cashier", payer = "customer") => db.query("select app_settle_bills($1,$2,$3)", [staff[who], randomUUID(), JSON.stringify({ action: "collect_batch", payer, details: {}, entries: lines.map(([method, amountPaise, transactionId = null]) => ({ billId: bill.id, amountPaise, method, transactionId })) })]);
  const paid = async bill => (await db.query("select method,amount_paise::int amount,transaction_id ref from payments where bill_id=$1 order by amount_paise", [bill.id])).rows;
  const b = await submit("sa");
  for (const ref of [null, "", "   "]) await assert.rejects(pay(b, [["Card", 100000, ref]]), /Payment reference required/);
  for (const wrong of ["card", "CARD", "Debit"]) await assert.rejects(pay(b, [[wrong, 100000, "1"]]), /Choose payment method/);
  await assert.rejects(pay(b, [["Card", 40000, "004521"]]), /part payment/); assert.deepEqual(await paid(b), []);
  await pay(b, [["Card", 100000, " 004521 "]]); assert.deepEqual(await paid(b), [{ method: "Card", amount: 100000, ref: "004521" }]); assert.equal((await row(b)).status, "paid");
  const split = await submit("sa"); await pay(split, [["Cash", 10000, "dropped"], ["GPay", 20000, "G1"], ["Card", 70000, "636212345678"]]);
  assert.deepEqual(await paid(split), [{ method: "Cash", amount: 10000, ref: null }, { method: "GPay", amount: 20000, ref: "G1" }, { method: "Card", amount: 70000, ref: "636212345678" }]);
  for (const [method, ref] of [["Cash", null], ["GPay", "G2"], ["Cheque", "001234"], ["Demand Draft", "D1"], ["Other: Bank transfer", null]]) { const x = await submit("sa"); await pay(x, [[method, 100000, ref]]); assert.deepEqual(await paid(x), [{ method, amount: 100000, ref }]); }
  // The older single-bill route, now only used to close zero-amount bills, asks for the number too.
  const single = await submit("sa"), old = ref => db.query("select app_desk_action($1,'collect',$2,'','Card',$3)", [staff.cashier, single.id, ref]);
  await assert.rejects(old(null), /Card slip number is required/); assert.deepEqual(await paid(single), []);
  // Insurance: the customer's share can be paid by card, the insurer's cannot.
  const ins = await submit("sa"), form = { ...details, insurer: "X", responsibleStaffId: staff.sa }, entries = [{ billId: ins.id, insurerPaise: 60000 }];
  await request("sa", { action: "save_request", kind: "insurance", details: form, entries }); await step("sa", "submit_request", ins); await step("tl", "approve_request", ins, { kind: "insurance", details: form, entries }); await step("cashier", "acknowledge_request", ins);
  for (const method of ["Card", "Cash"]) await assert.rejects(pay(ins, [[method, 60000, "9"]], "accounts", "insurer"), new RegExp(method + " is not valid for an insurer collection"));
  await pay(ins, [["Card", 40000, "9"]]); await pay(ins, [["Cheque", 60000, "C9"]], "accounts", "insurer"); assert.equal((await row(ins)).status, "paid");
});
await check_("a branch with no Team Leader: the chosen counter sale person and the BP Manager cancel, and other branches do not change", async () => {
  const branch = (await one("insert into branches(code,name) values('EEE1','EEE1') returning id")).id, hash = "scrypt$32768$8$3$" + "0".repeat(32) + "$" + "0".repeat(128);
  for (const [key, role] of [["eBpm", "bp_manager"], ["eBp", "service_advisor_bp"], ["eCs1", "counter_sale"], ["eCs2", "counter_sale"], ["eCash", "cashier"]]) staff[key] = (await one("select app_staff_account($1,'create_staff',null,$6,$2,$3,$4,null,$5) id", [staff.admin, "e_" + key.toLowerCase(), key, role, branch, hash])).id;
  const set = (who, target, on) => db.query("select app_set_counter_sale_canceller($1,$2,$3)", [staff[who], staff[target], on]), has = async key => (await one("select can_cancel_counter_sale c from profiles where id=$1", [staff[key]])).c;
  const before = await submit("eCs2"); for (const who of ["eCs1", "eCs2", "eBpm", "eBp", "eCash", "tl"]) await assert.rejects(cancel(who, before), /not authorised|not found in your branch|Only the approving/);
  assert.equal(await seen("eCs1", before), undefined, "no power, no extra visibility");
  for (const who of ["eBpm", "eCs1", "eCash"]) await assert.rejects(set(who, "eCs1", true), /Super admin/);
  await assert.rejects(set("admin", "eBp", true), /active counter sale/); await set("admin", "eCs1", true); await assert.rejects(set("admin", "eCs2", true), /eCs1 already cancels/);
  assert.equal((await seen("eCs1", before)).cancel_by, "counter_sale"); const hidden = await draft("eCs2"); assert.equal(await seen("eCs1", hidden), undefined, "a colleague's draft stays private");
  for (const who of ["eCs2", "eBpm", "eBp", "eCash", "tl", "cs", "acc1"]) await assert.rejects(cancel(who, before), /not authorised|not found in your branch|counter sale person assigned/);
  await cancel("eCs1", before); assert.equal((await row(before)).cancelled_by, staff.eCs1); const own = await submit("eCs1"); await cancel("eCs1", own);
  // Paid bills and other people's departments stay out of reach.
  const paid = await submit("eCs1"); await collect([paid], "eCash"); await assert.rejects(cancel("eCs1", paid), /Money has been collected/);
  // A BP bill whose customer also has a counter bill: no Team Leader here, so the BP Manager keeps it.
  const bp = await submit("eBp", { customer: "EMIX" }), counter = await submit("eCs2", { customer: "EMIX", amount: 5000 });
  assert.equal((await seen("eBpm", bp)).cancel_by, "bp_team_leader"); await assert.rejects(cancel("eCs1", bp), /only has BP bills|BP Team Leader/); await assert.rejects(cancel("eBpm", counter), /counter sale person assigned/); await cancel("eBpm", bp);
  // Replacing a counter bill puts the request in front of the same person.
  const next = await draft("eCs2", { customer: "EMIX", amount: 5000 }); await confirm(next, { replacements: { [next.id]: counter.id } });
  assert.equal((await seen("eCs1", counter)).replaced_by.id, next.id); await cancel("eCs1", counter, "Replaced"); await collect([next], "eCash");
  // Another branch still sends counter bills to its Team Leader.
  const other = await submit("cs"); await assert.rejects(cancel("cs", other), /not authorised/); await assert.rejects(cancel("eCs1", other), /not found in your branch/); await cancel("tl", other);
  await db.query("select app_staff_account($1,'toggle_staff',$2,enabled=>false,branch_id=>null)", [staff.admin, staff.eCs1]); assert.equal(await has("eCs1"), false, "goes with the login");
  await set("admin", "eCs2", true); await db.query("select app_staff_account($1,'change_role',$2,role_name=>'service_advisor_bp',branch_id=>null)", [staff.admin, staff.eCs2]); assert.equal(await has("eCs2"), false, "goes with the role");
  for (const role of ["anon", "authenticated"]) assert.equal((await one("select has_function_privilege($1,'app_set_counter_sale_canceller(uuid,uuid,boolean)','execute') p", [role])).p, false);
});
await check_("head office sees every branch, matches each branch's own figures, finds missing numbers and changes nothing", async () => {
  await person("head", "accounts_head", null);
  const branch = async code => (branches[code] = (await one("insert into branches(code,name) values($1,$1) returning id", [code])).id);
  await branch("HQA1"); await branch("HQB1"); await branch("HQC1");
  for (const [key, role, at] of [["hSa", "service_advisor", "HQA1"], ["hCash", "cashier", "HQA1"], ["hAcc", "accounts_head", "HQA1"], ["hTl", "team_leader", "HQA1"], ["hSaB", "service_advisor", "HQB1"], ["hCashB", "cashier", "HQB1"]]) await person(key, role, at);
  const call = async (fn, args, types) => (await one(`select ${fn}(${args.map((_, i) => "$" + (i + 1) + "::" + types[i]).join(",")}) r`, args.map(a => a && typeof a === "object" ? JSON.stringify(a) : a))).r;
  const today = (await one("select (now() at time zone 'Asia/Kolkata')::date::text d")).d;
  const overview = async (from = today, to = today, who = "head") => Object.fromEntries((await call("app_head_overview", [staff[who], from, to], ["uuid", "date", "date"])).branches.map(b => [b.code, b]));
  const invoices = (filter = {}, after = null, size = 50, who = "head") => call("app_head_invoices", [staff[who], filter, after, size], ["uuid", "jsonb", "jsonb", "int"]);
  const missing = (at = null, since = null) => call("app_head_missing", [staff.head, at, since], ["uuid", "uuid", "date"]);
  const payments = (filter = {}, after = null, size = 50) => call("app_head_payments", [staff.head, filter, after, size], ["uuid", "jsonb", "jsonb", "int"]);

  const paid = await submit("hSa", { reference: "TXH26-00100", amount: 100000 }), owed = await submit("hSa", { reference: "TXH26-00103", amount: 250000, vehicle: "KL 09 XY 7777" });
  await collect([paid], "hCash"); const other = await submit("hSaB", { reference: "TXJ26-00500", amount: 70050 }); await collect([other], "hCashB");
  const gone = await submit("hSa", { reference: "TXH26-00104", amount: 999900 }); await cancel("hTl", gone);
  const onCredit = await draft("hSa", { reference: "TXH26-00105", amount: 300000 }); await credit([onCredit]); await confirm(onCredit);
  const waiting = (await overview()).HQA1; assert.equal(waiting.approval, 300000); assert.equal(waiting.credit, 0);
  await step("hTl", "approve_request", onCredit, { kind: "credit", details: { ...details, responsibleStaffId: staff.hSa }, entries: [{ billId: onCredit.id, creditPaise: 300000 }] });
  const all = await overview(), a = all.HQA1;
  assert.deepEqual([a.bills, a.billed, a.received, a.unpaid, a.unpaid_bills, a.credit, a.credit_bills, a.approval, a.customers, a.payments, a.staff], [4, 650000, 100000, 250000, 1, 300000, 1, 0, 100000, 1, 4]);
  assert.deepEqual([all.HQB1.customers, all.HQB1.unpaid, all.HQC1.bills, all.HQC1.staff, all.HQC1.last_at], [70050, 0, 0, 0, null], "a branch that has not started is still listed");
  assert.equal(Object.keys(all).length, (await one("select count(*)::int n from branches")).n, "every branch is listed");
  assert.equal((await overview("2020-01-01", "2020-01-02")).HQA1.customers, 0, "collections follow the chosen days"); assert.equal((await overview("2020-01-01", "2020-01-02")).HQA1.unpaid, 250000, "what is owed does not");

  // Every submitted bill, from every test branch, once each, however small the pages.
  const everything = (await db.query("select b.id from bills b join uploads u on u.id=b.upload_id where u.confirmed_at is not null")).rows.map(r => r.id).sort(), found = [];
  for (let after = null; ;) { const { rows } = await invoices({}, after, 7); found.push(...rows.map(r => r.id)); if (rows.length < 7) break; after = rows.at(-1); }
  assert.deepEqual([...found].sort(), everything); const hidden = await draft("hSa", { reference: "TXH26-00102" }); assert.equal((await invoices({ query: "TXH26-00102" })).rows.length, 0, "drafts are not listed");
  const own = await invoices({ branch: branches.HQA1 }); assert.deepEqual(own.rows.map(r => r.status), ["credit", "cancelled", "unpaid", "paid"]); assert.equal(own.counts.credit.owed, 300000); assert.equal(own.counts.cancelled.owed, 0);
  const only = await invoices({ branch: branches.HQA1, status: "unpaid" }); assert.deepEqual(only.rows.map(r => r.invoice), ["TXH26-00103"]); assert.equal(only.counts.paid.bills, 1, "counts still cover the other statuses");
  for (const query of ["txh26-00103", "TXH2600103", "kl09xy7777", "KL 09 XY"]) assert.deepEqual((await invoices({ query })).rows.map(r => r.id), [owed.id], query);
  assert.equal((await invoices({ query: "%" })).rows.length, 0, "a search is plain text"); assert.equal((await invoices({ from: "2020-01-01", to: "2020-01-02" })).rows.length, 0);

  // 101 and 102 were never submitted; 102 is in a draft. 104 was cancelled, so it is not missing.
  const gaps = await missing(branches.HQA1); assert.deepEqual(gaps.rows.map(r => [r.invoice, r.draft_by]), [["TXH26-00102", "hSa"], ["TXH26-00101", null]]); assert.equal(gaps.total, 2);
  assert.deepEqual([gaps.rows[0].after, gaps.rows[0].before, gaps.groups[0].missing], ["TXH26-00100", "TXH26-00103", 2]); assert.equal((await missing(branches.HQB1)).total, 0);
  await confirm(hidden); assert.deepEqual((await missing(branches.HQA1)).rows.map(r => r.invoice), ["TXH26-00101"], "submitting it closes the gap");
  await submit("hSa", { reference: "TXH26-09000" }); assert.equal((await missing(branches.HQA1)).total, 1, "a jump to a far-off number is not thousands of missing bills");
  assert.equal((await missing(branches.HQA1, "2099-01-01")).total, 0);

  // Two branches numbering from one series both answer for its gaps; one stray bill does not count as sharing.
  assert.deepEqual(gaps.rows[0].branch_ids, [branches.HQA1]);
  await submit("hSaB", { reference: "TXH26-00107" }); assert.deepEqual((await missing(branches.HQA1)).rows.map(r => [r.invoice, r.branch_ids.length]), [["TXH26-00106", 1], ["TXH26-00101", 1]]);
  await submit("hSaB", { reference: "TXH26-00108" }); for (const at of ["HQA1", "HQB1"]) { const both = await missing(branches[at]); assert.equal(both.total, 2, at); assert.deepEqual(both.rows[0].branch_ids, [branches.HQA1, branches.HQB1], "the busier one first"); assert.equal(both.groups.length, 1); }
  const shared = await overview(); assert.deepEqual([shared.HQA1.missing, shared.HQB1.missing, shared.HQC1.missing], [(await missing(branches.HQA1, today)).total, (await missing(branches.HQB1, today)).total, 0]);

  const received = await payments({ branch: branches.HQA1 }); assert.deepEqual(received.methods, { Cash: { payments: 1, amount: 100000 } }); assert.equal(received.rows[0].bill_id, paid.id);
  assert.deepEqual((await payments({ query: "700.50" })).rows.map(r => r.bill_id), [other.id]); assert.deepEqual((await payments({ query: "TXJ26", method: "Cash" })).rows.map(r => r.bill_id), [other.id]); assert.equal((await payments({ query: "TXJ26", method: "GPay" })).rows.length, 0);

  const lent = await call("app_head_credit", [staff.head], ["uuid"]); assert.ok(lent.bills.some(b => b.id === onCredit.id && b.settlement.details.employeeId === "159")); assert.ok(lent.bills.every(b => b.settlement.kind === "credit")); assert.deepEqual(lent.audit, []);
  const opened = await call("app_head_bill", [staff.head, paid.id], ["uuid", "uuid"]); assert.deepEqual(opened.bills.map(b => b.id), [paid.id]); assert.equal(opened.payments.length, 1); assert.ok(opened.audit.length); assert.ok(opened.staff.some(p => p.id === staff.hCash));
  await assert.rejects(call("app_head_bill", [staff.head, (await draft("hSa")).id], ["uuid", "uuid"]), /Bill not found/);
  assert.deepEqual((await call("app_head_people", [staff.head, branches.HQA1], ["uuid", "uuid"])).map(p => [p.name, p.bills]).sort(), [["hAcc", 0], ["hCash", 0], ["hSa", 6], ["hTl", 0]]);

  // Only head office gets in, and it cannot record money. A branch's own accounts head is unaffected.
  for (const who of ["hAcc", "hCash", "hTl", "hSa", "admin", "guard"]) for (const [fn, args, types] of [["app_head_overview", [today, today], ["date", "date"]], ["app_head_invoices", [{}], ["jsonb"]], ["app_head_missing", [], []], ["app_head_payments", [{}], ["jsonb"]], ["app_head_credit", [], []], ["app_head_bill", [paid.id], ["uuid"]], ["app_head_people", [branches.HQA1], ["uuid"]]])
    await assert.rejects(call(fn, [staff[who], ...args], ["uuid", ...types]), /Head office access required/, who + " " + fn);
  for (const payer of ["customer", "insurer"]) await assert.rejects(collect([owed], "head", payer), /can view but not change/);
  await assert.rejects(cancel("head", owed), /not authorised/); await db.query("update profiles set active=false where id=$1", [staff.head]); await assert.rejects(overview(), /Active staff login/);
  for (const role of ["anon", "authenticated"]) { assert.equal((await one("select bool_or(has_function_privilege($1,oid,'execute')) p from pg_proc where proname like 'app_head_%' or proname in ('head_missing','head_snapshot','head_office_check')", [role])).p, false); assert.equal((await one("select has_table_privilege($1,'head_bills','select') p", [role])).p, false); }
});
await check_("the quick workspace and the older pages together hold exactly what the full one held, for everyone", async () => {
  // Age two thirds of all bills, leaving their state as the earlier checks made it.
  await db.exec("set session_replication_role=replica"); await db.query("create temp table aged as select id, upload_id, settlement_id from bills where hashtext(id::text) % 3 <> 0");
  await db.query("update bills set updated_at=now()-interval '20 days', created_at=created_at-interval '20 days', cancelled_at=cancelled_at-interval '20 days' where id in (select id from aged)"); await db.query("update uploads set confirmed_at=confirmed_at-interval '20 days' where id in (select upload_id from aged)");
  await db.query("update payments set recorded_at=now()-interval '20 days' where bill_id in (select id from aged)"); await db.query("update settlement_cases set approved_at=approved_at-interval '20 days', receipt_issued_at=receipt_issued_at-interval '20 days' where id in (select settlement_id from aged)"); await db.exec("set session_replication_role=origin");
  await db.query("update profiles set active=true where id=$1", [staff.head]);
  const sorted = list => list.map(x => x.id).sort(); let aged = 0, everyone = 0;
  for (const [who, id] of Object.entries(staff)) {
    const p = await one("select active, must_change_password, role from profiles where id=$1", [id]); if (!p?.active || p.must_change_password) continue;
    if (p.role === "security") { for (const fn of ["app_desk_current($1)", "app_desk_older($1)", "app_activity($1)"]) await assert.rejects(db.query("select " + fn, [id]), /not accessible/); continue; }
    const full = await snapshot(who), now = (await one("select app_desk_current($1) s", [id])).s, bills = [], payments = []; everyone++;
    for (let after = null; ;) { const page = (await one("select app_desk_older($1,$2::jsonb,4) s", [id, after && JSON.stringify(after)])).s; bills.push(...page.bills); payments.push(...page.payments); assert.equal(page.cutoff, now.cutoff); if (!page.next) break; after = page.next; }
    assert.equal(bills.length, now.older, who); aged += bills.length; assert.deepEqual(sorted([...now.bills, ...bills]), sorted(full.bills), who); assert.deepEqual(sorted([...now.payments, ...payments]), sorted(full.payments), who); assert.deepEqual(sorted(now.staff), sorted(full.staff), who); assert.deepEqual(now.audit, []);
    const whole = new Map(full.bills.map(b => [b.id, b]));
    for (const b of [...now.bills, ...bills]) { const f = whole.get(b.id); for (const key of Object.keys(b)) { if (key === "field_confidence") assert.deepEqual(b[key].document ?? null, f[key]?.document ?? null); else if (key === "settlement" && b[key]) { const { submitted_snapshot, approved_snapshot, ...rest } = f[key]; assert.deepEqual(b[key], rest); assert.ok(submitted_snapshot !== undefined || approved_snapshot !== undefined); } else if (key === "uploads") { const { file_hash, ...rest } = f[key]; assert.deepEqual({ ...b[key], file_hash: undefined }, { ...rest, file_hash: undefined }); assert.ok(b[key].file_hash === undefined || b[key].file_hash === file_hash); } else assert.deepEqual(b[key], f[key], who + " " + key); } }
    // Nothing that still needs someone may be held back.
    for (const b of bills) { const f = whole.get(b.id); assert.ok(f.uploads.confirmed_at); assert.ok(f.cancelled_at || !f.settlement || f.settlement.revoked || f.settlement.receipt_number, "waiting for a receipt"); assert.ok(f.cancelled_at || f.amount_paise === null || full.payments.filter(y => y.bill_id === b.id && !y.is_archived).reduce((n, y) => n + y.amount_paise, 0) === f.amount_paise, "unpaid"); }
    const file = async target => (await one("select app_bill_file($1,$2) f", [id, target])).f, uploader = ["service_advisor", "accessories", "counter_sale", "service_advisor_bp"].includes(p.role);
    for (const b of full.bills.slice(0, 6)) { const allowed = uploader ? b.uploaded_by === id || (b.cancel_by === p.role && (await one("select can_cancel_accessories or can_cancel_counter_sale c from profiles where id=$1", [id])).c) : p.role !== "cashier" && who !== "head" || Boolean(b.uploads.confirmed_at); assert.equal(Boolean(await file(b.id)), Boolean(allowed), who + " opens a PDF"); }
    const unseen = (await db.query("select id from bills where not (id = any($1)) limit 2", [full.bills.map(b => b.id)])).rows; for (const b of unseen) { assert.equal(await file(b.id), null, who); await assert.rejects(db.query("select app_bill_history($1,$2)", [id, b.id]), /Bill not found/); }
    if (full.bills[0]) { const h = (await one("select app_bill_history($1,$2) h", [id, full.bills[0].id])).h; assert.deepEqual(sorted(h.audit), sorted(full.audit.filter(a => a.bill_id === full.bills[0].id))); for (const a of h.audit) if (a.actor_id) assert.ok(h.people[a.actor_id] !== undefined || a.actor_id); }
    if (p.role === "super_admin") { const all = []; for (let after = null; ;) { const { audit } = (await one("select app_activity($1,$2::jsonb,100) s", [id, after && JSON.stringify(after)])).s; all.push(...audit); if (audit.length < 100) break; after = { at: audit.at(-1).created_at, id: audit.at(-1).id }; } assert.deepEqual(sorted(all), sorted(full.audit)); } else await assert.rejects(db.query("select app_activity($1)", [id]), /Super admin/);
  }
  assert.ok(aged > 20 && everyone > 15, aged + " " + everyone);
  // Touching an old bill brings it back into the quick workspace.
  const old = (await one("select app_desk_older($1) s", [staff.accounts])).s.bills.find(b => b.amount_paise > 0 && !b.cancelled_at), paid = await one("select id from payments where bill_id=$1 limit 1", [old.id]); await db.query("select app_desk_action($1,'reverse',$2,'Wrong entry','')", [staff.admin, paid.id]);
  assert.ok((await one("select app_desk_current($1) s", [staff.accounts])).s.bills.some(b => b.id === old.id));
  for (const role of ["anon", "authenticated"]) assert.equal((await one("select bool_or(has_function_privilege($1,oid,'execute')) p from pg_proc where proname like 'desk_%' or proname in ('app_desk_current','app_desk_older','app_bill_history','app_activity','app_bill_file')", [role])).p, false);
});
await check_("a bank transfer is its own payment method and needs its reference", async () => {
  await db.query("update profiles set active=true where id=$1", [staff.cashier]);
  const pay = (b, method, transactionId) => db.query("select app_settle_bills($1,$2,$3)", [staff.cashier, randomUUID(), JSON.stringify({ action: "collect_batch", payer: "customer", details: {}, entries: [{ billId: b.id, amountPaise: b.amount, method, transactionId }] })]);
  const b = await submit("sa"); await assert.rejects(pay(b, "Bank Transfer", null), /reference required/); await pay(b, "Bank Transfer", "UTR123"); assert.deepEqual((await db.query("select method, transaction_id from payments where bill_id=$1", [b.id])).rows, [{ method: "Bank Transfer", transaction_id: "UTR123" }]);
});
await check_("one car's bills come together by VIN, whatever the customer record", async () => {
  await db.query("update profiles set active=true where id=any($1)", [[staff.sa, staff.acc1, staff.bp, staff.cs, staff.tl]]);
  let n = 0; const chassis = () => "MBJTESTCAR" + String(1000000 + ++n), group = async b => one("select g.* from bill_groups g join bills b on b.group_id=g.id where b.id=$1", [b.id]);
  const others = (departments = ["accessories"], totalCount = 2) => ({ others: { hasOtherBills: true, departments, totalCount } });
  // The usual fault: the accessories bill has no customer ID, so it is a different customer record.
  const v1 = chassis(), a = await submit("sa", { vin: v1, vehicle: "KL05AA1111" }, others()); assert.equal((await group(a)).status, "waiting"); await assert.rejects(collect([a]), /still need to upload/);
  assert.equal(await seen("acc1", a), undefined, "not theirs yet");
  const b = await submit("acc1", { vin: v1, vehicle: "", customer: null }); assert.equal((await group(b)).id, (await group(a)).id); assert.equal((await group(a)).status, "complete");
  assert.notEqual((await row(a)).customer_id, (await row(b)).customer_id, "customer records and payments stay apart"); await collect([a]); await collect([b]);
  // Each sees the other's bill for that car, and nobody else does.
  assert.ok(await seen("sa", b)); assert.ok(await seen("acc1", a)); assert.equal(await seen("acc2", a), undefined); assert.equal(await seen("accB", a), undefined);
  // The other way round: the accessories bill came first and said nothing.
  const v2 = chassis(), early = await submit("acc1", { vin: v2, customer: null }), late = await submit("sa", { vin: v2 }, others()); assert.equal((await group(early)).id, (await group(late)).id); assert.equal((await group(late)).status, "complete");
  // Three expected: two here is still waiting, and a person's own department is not pulled in by mistake.
  const v3 = chassis(), acc = await submit("acc1", { vin: v3 }), other = await submit("cs", { vin: v3 }), sa3 = await submit("sa", { vin: v3 }, others(["accessories", "service_advisor_bp"], 3)); assert.equal((await group(acc)).id, (await group(sa3)).id); assert.equal(await group(other), undefined, "counter sale was not said"); assert.equal((await group(sa3)).status, "waiting");
  await submit("bp", { vin: v3 }); assert.equal((await group(sa3)).status, "complete");
  // Not another branch's, not last month's, not a car that already left, not a cancelled bill, not a part-read VIN.
  const v4 = chassis(), far = await submit("accB", { vin: v4 }), old = await submit("acc1", { vin: v4 }), gone = await submit("acc1", { vin: v4 }), dead = await submit("acc1", { vin: v4 });
  await db.query("update uploads set confirmed_at=now()-interval '8 days' where id=$1", [old.upload]); await db.query("update bills set cancelled_at=now(), cancelled_by=$2, cancellation_reason='x' where id=$1", [dead.id, staff.tl]);
  await db.query("update bills set vin='', vehicle_no_display='KL05AA4444' where id=$1", [gone.id]); await collect([gone]); assert.equal((await check(await issue(gone), true)).confirmed, true); await db.query("update bills set vin=$2 where id=$1", [gone.id, v4]);
  const s4 = await submit("sa", { vin: v4, vehicle: "KL05AA4444" }, others()); for (const x of [far, old, gone, dead]) assert.equal(await group(x), undefined); assert.equal((await group(s4)).status, "waiting");
  const half = await submit("sa", { vin: "MBJ123", vehicle: "KL05AA5555" }, others()), alsoHalf = await submit("acc1", { vin: "MBJ123", vehicle: "KL05AA6666" }); assert.equal(await group(alsoHalf), undefined); assert.equal((await group(half)).status, "waiting");
  // Without a VIN the plate and customer still work, as before.
  const p1 = await submit("sa", { customer: "PLATE1", vehicle: "KL05AA7777" }, others()), p2 = await submit("acc1", { customer: "PLATE1", vehicle: "KL05AA7777", amount: 4200 }); assert.equal((await group(p2)).id, (await group(p1)).id);
  // A group left open from an earlier visit does not take this visit's bill.
  const v6 = chassis(), open = await submit("sa", { vin: v6, vehicle: "KL05AA8888" }, others()); await db.query("update uploads set confirmed_at=now()-interval '9 days' where id=$1", [open.upload]); await db.query("update bills set created_at=now()-interval '9 days' where id=$1", [open.id]);
  const again = await submit("acc1", { vin: v6, vehicle: "", customer: null }); assert.equal(await group(again), undefined); assert.equal((await group(open)).status, "waiting");
  // An earlier visit's bill stays with the person who made it.
  const v5 = chassis(), past = await submit("sa", { vin: v5 }); await db.query("update bills set created_at=now()-interval '9 days' where id=$1", [past.id]); await submit("acc1", { vin: v5 }); assert.equal(await seen("acc1", past), undefined);
});
await check_("advisors are told about their own bills, and can remind another department", async () => {
  await db.query("update profiles set active=true where id=any($1)", [[staff.sa, staff.acc1, staff.acc2, staff.accB, staff.tl, staff.cashier, staff.guard]]);
  const save = (key, name = key) => db.query("select app_save_push($1,$2,$3,'k','a')", [staff[key], "b".repeat(64), "https://fcm.googleapis.com/adv-" + name]);
  await db.query("delete from push_subscriptions"); for (const key of ["sa", "acc1", "acc2", "accB", "tl"]) await save(key);
  const names = phones => phones.map(p => p.endpoint.split("adv-")[1]).sort(), decision = async id => (await one("select app_push_decision($1) r", [id])).r;
  // Approved and returned.
  const c = await submit("sa", { amount: 500000 }); await credit([c]); const id = (await caseOf(c)).id; assert.equal(await decision(id), null); await step("sa", "submit_request", c); assert.equal(await decision(id), null);
  await step("tl", "return_request", c, { reason: "Add the due date" }); let d = await decision(id); assert.deepEqual([d.state, d.kind, d.bill_id, names(d.phones)], ["returned", "credit", c.id, ["sa"]]);
  await step("sa", "submit_request", c); await step("tl", "approve_request", c, { kind: "credit", details: { ...details, responsibleStaffId: staff.sa }, entries: [{ billId: c.id, creditPaise: c.amount }] }); d = await decision(id); assert.deepEqual([d.state, names(d.phones)], ["approved", ["sa"]]);
  // Paid: one alert each, and only for bills now paid in full.
  const paid = async bills => (await one("select app_push_paid($1) r", [JSON.stringify(bills.map(b => b.id))])).r;
  const x = await submit("sa", { customer: "PAY", amount: 1000 }), y = await submit("sa", { customer: "PAY", amount: 2000 }), z = await submit("acc1", { customer: "PAY", amount: 4000 }), w = await submit("acc1", { customer: "PAY", amount: 8000 });
  assert.deepEqual(await paid([x, y, z, w]), []); await collect([x, y, z]);
  assert.deepEqual((await paid([x, y, z, w])).map(r => [r.bills, r.amount_paise, names(r.phones)]).sort((p, q) => q[0] - p[0]), [[2, 3000, ["sa"]], [1, 4000, ["acc1"]]]);
  // Left.
  const g = await submit("sa", { vehicle: "KL05BB1111" }); await collect([g]); const pass = await issue(g), left = async () => (await one("select app_push_left($1) r", [pass.hash])).r;
  await check(pass); assert.deepEqual(await left(), []); assert.equal((await check(pass, true)).confirmed, true); assert.deepEqual((await left()).map(r => [r.bills, r.bill_id, names(r.phones)]), [[1, g.id, ["sa"]]]); assert.notEqual((await check(pass, true)).confirmed, true, "a second scan tells nobody");
  // Remind.
  const r1 = await submit("sa", { vin: "MBJTESTCAR9000001" }, { others: { hasOtherBills: true, departments: ["accessories", "service_advisor_bp"], totalCount: 3 } }), gid = (await row(r1)).group_id;
  const remind = who => one("select app_remind_group($1,$2) r", [staff[who], gid]), asked = async who => (await one("select app_desk_current($1) s", [staff[who]])).s.asked;
  await assert.rejects(remind("acc1"), /Only staff with a bill/); assert.deepEqual(await asked("acc1"), []);
  const sent = (await remind("sa")).r; assert.deepEqual([sent.by, sent.departments, names(sent.phones)], ["sa", ["accessories", "service_advisor_bp"], ["acc1", "acc2"]]); await assert.rejects(remind("sa"), /less than 30 minutes/);
  assert.deepEqual((await asked("acc1")).map(q => [q.id, q.by, q.by_role]), [[gid, "sa", "service_advisor"]]); for (const who of ["sa", "accB", "cs", "cashier", "tl"]) assert.deepEqual(await asked(who), [], who);
  // Once accessories send theirs, only body and paint is still asked.
  await submit("acc1", { vin: "MBJTESTCAR9000001" }); assert.deepEqual(await asked("acc2"), []); assert.equal((await asked("bp")).length, 1);
  await db.query("select app_bill_group_release($1,$2,'No more')", [staff.sa, gid]); assert.deepEqual(await asked("bp"), []); await assert.rejects(remind("sa"), /Nothing is missing/);
  for (const role of ["anon", "authenticated"]) assert.equal((await one("select bool_or(has_function_privilege($1,oid,'execute')) p from pg_proc where proname in ('car_vin','push_phones','app_push_decision','app_push_paid','app_push_left','app_remind_group','group_missing','desk_asked')", [role])).p, false);
});
await check_("an advisor finds a vehicle's past bills and unpaid credit, in their own branch only", async () => {
  await db.query("update profiles set active=true where id=any($1)", [[staff.sa, staff.acc1, staff.accB, staff.bp, staff.cs, staff.tl, staff.cashier]]);
  const look = async (who, plate) => (await one("select app_vehicle_history($1,$2) r", [staff[who], plate])).r, refs = list => list.map(l => l.id).sort(), ids = (...bills) => bills.map(b => b.id).sort();
  const plate = "KL09HH1234", vin = "MBJTESTCAR9100001", a = await submit("sa", { vehicle: "KL-09 HH 1234", vin, customer: "HIST1", amount: 1000 }), b = await submit("acc1", { vehicle: "", vin, customer: null, amount: 2000 });
  const far = await submit("accB", { vehicle: plate, vin, customer: "HIST1", amount: 3000 }), dead = await submit("sa", { vehicle: plate, vin, customer: "HIST1", amount: 4000 }); await draft("sa", { vehicle: plate, vin, customer: "HIST1", amount: 5000 });
  await db.query("update bills set cancelled_at=now(), cancelled_by=$2, cancellation_reason='x' where id=$1", [dead.id, staff.tl]); await collect([a]);
  // The same customer owes approved credit on another car; a second request there is not approved.
  const approve = async c => { await credit([c]); await step("sa", "submit_request", c); await step("tl", "approve_request", c, { kind: "credit", details: { ...details, responsibleStaffId: staff.sa }, entries: [{ billId: c.id, creditPaise: c.amount }] }); };
  const owed = await submit("sa", { vehicle: "KL09HH9999", customer: "HIST1", amount: 6000 }), asked = await submit("sa", { vehicle: "KL09HH9999", customer: "HIST1", amount: 7000 }); await approve(owed); await credit([asked]);
  for (const who of ["sa", "bp", "cs"]) { const h = await look(who, "kl 09 hh 1234"); assert.deepEqual([h.plate, h.total, refs(h.bills), refs(h.credit)], [plate, 2, ids(a, b), ids(owed)], who); }
  const h = await look("sa", plate), mine = h.bills.find(l => l.id === a.id), theirs = h.bills.find(l => l.id === b.id);
  assert.deepEqual([mine.mine, mine.left_paise, mine.role], [true, 0, "service_advisor"]); assert.deepEqual([theirs.mine, theirs.left_paise, theirs.role, theirs.kind], [false, 2000, "accessories", null]); assert.deepEqual([h.credit[0].left_paise, h.credit[0].approved, h.credit[0].kind], [6000, true, "credit"]);
  assert.ok(!new RegExp(details.contactNumber + "|contact|uploaded_by|full_name|phone", "i").test(JSON.stringify(h)), "no phone numbers or colleagues' names");
  assert.deepEqual(refs((await look("accB", plate)).bills), ids(far)); assert.deepEqual((await look("accB", plate)).credit, []);
  assert.deepEqual([(await look("sa", "KL09HH0000")).total, (await look("sa", "KL09HH0000")).credit], [0, []]);
  for (const part of ["", "KL09", "12345", "MV01 GSJ26"]) await assert.rejects(look("sa", part), /full number plate/); for (const who of ["cashier", "tl"]) await assert.rejects(look(who, plate), /Advisor role required/);
  // Once the credit is paid it is no longer owed.
  await collect([owed]); assert.deepEqual((await look("sa", plate)).credit, []);
  for (const role of ["anon", "authenticated"]) assert.equal((await one("select bool_or(has_function_privilege($1,oid,'execute')) p from pg_proc where proname in ('app_vehicle_history','history_lines')", [role])).p, false);
});
await check_("leaders record credit payments, accounts and the cashier record both shares, and a leader's cash waits for the cashier", async () => {
  await db.query("update profiles set active=true where id=any($1)", [[staff.sa, staff.bp, staff.acc1, staff.tl, staff.oversight, staff.bptl, staff.cashier, staff.accounts, staff.tlB]]);
  await person("payBpm", "bp_team_leader", "AAA1"); await db.query("update profiles set manager=true where id=$1", [staff.payBpm]); await person("cashB", "cashier", "BBB1"); await person("accHO", "accounts_head", null);
  const pay = (who, b, amountPaise, method = "Cash", payer = "customer") => db.query("select app_settle_bills($1,$2,$3)", [staff[who], randomUUID(), JSON.stringify({ action: "collect_batch", payer, details: {}, entries: [{ billId: b.id, amountPaise, method, transactionId: ["Cash"].includes(method) ? null : "R1" }] })]);
  const rows = async b => (await db.query("select id, method, taken_by, handover_due due, handed_over_at is not null handed, amount_paise::int amount from payments where bill_id=$1 order by recorded_at, amount_paise desc", [b.id])).rows;
  const approve = async (b, kind = "credit") => { const form = { ...details, insurer: "X", responsibleStaffId: staff[b.by] }, entries = [kind === "credit" ? { billId: b.id, creditPaise: b.amount } : { billId: b.id, insurerPaise: 60000 }];
    await request(b.by, { action: "save_request", kind, details: form, entries }); await step(b.by, "submit_request", b); await step(b.by === "bp" ? "payBpm" : "tl", "approve_request", b, { kind, details: form, entries }); return b; };
  // Nobody records anything before approval, and nobody else afterwards.
  const waiting = await submit("sa"); await credit([waiting]); await step("sa", "submit_request", waiting); for (const who of ["tl", "accounts", "cashier"]) await assert.rejects(pay(who, waiting, 100), /TL approval required/, who);
  const c = await approve(await submit("sa"));
  for (const [who, why] of [["oversight", /approves requests/], ["bptl", /approves requests/], ["payBpm", /Bill not found/], ["tlB", /Bill not found/], ["sa", /Cashier role/], ["admin", /Cashier role/], ["accHO", /cannot|can view/], ["cashB", /Bill not found/]]) await assert.rejects(pay(who, c, 100), why, who);
  await assert.rejects(pay("tl", c, 100, "Cheque", "insurer"), /cashier or accounts/); await assert.rejects(pay("tl", c, 100001), /exceeds the outstanding balance/); assert.deepEqual(await rows(c), []);
  // Before the cashier has accepted the request: cash waits, bank money does not.
  assert.equal((await caseOf(c)).acknowledged_at, null); await pay("tl", c, 60000); await pay("tl", c, 15000, "Cheque"); await pay("tl", c, 10000, "GPay"); await pay("accounts", c, 5000); await pay("cashier", c, 10000);
  assert.equal((await row(c)).status, "paid"); const all = await rows(c);
  assert.deepEqual(all.map(p => [p.method, p.taken_by, p.due, p.handed]), [["Cash", "leader", true, false], ["Cheque", "leader", true, false], ["GPay", "leader", false, false], ["Cash", "accounts", false, false], ["Cash", "cashier", false, false]]);
  // Paid, but the car still needs the cashier to accept the request first.
  assert.match((await issue(c)).error, /not cleared/); await step("cashier", "acknowledge_request", c); const pass = await issue(c); assert.equal(pass.error, undefined); assert.equal((await check(pass, true)).confirmed, true);
  // Only this branch's cashier confirms, only a leader's cash, and once.
  const got = (who, ...ids) => one("select app_confirm_handover($1,$2) n", [staff[who], JSON.stringify(ids)]);
  for (const who of ["tl", "accounts", "admin", "sa", "accHO"]) await assert.rejects(got(who, all[0].id), /Only the cashier/, who); await assert.rejects(got("cashB", all[0].id), /Payment not found/);
  for (const id of [all[2].id, all[3].id, randomUUID()]) await assert.rejects(got("cashier", all[0].id, id), /Payment not found/); await assert.rejects(got("cashier"), /Choose the money/); assert.equal((await rows(c))[0].handed, false);
  // Money still held keeps the bill on the cashier's quick workspace, however old it is.
  const old = async () => (await one("select desk_is_old(b, (now()+interval '3 days')::date) o from bills b where id=$1", [c.id])).o; await step("tl", "issue_receipt", c); assert.equal(await old(), false);
  assert.equal((await got("cashier", all[0].id, all[1].id)).n, 2); assert.equal((await got("cashier", all[0].id)).n, 0); assert.deepEqual((await rows(c)).slice(0, 2).map(p => p.handed), [true, true]); assert.equal(await old(), true);
  assert.equal((await one("select count(*)::int n from audit_events where bill_id=$1 and action='handover_confirmed'", [c.id])).n, 2);
  // A reversal: confirmed money leaves the receipts, money still held is no longer waiting and cannot be confirmed.
  const reverse = id => db.query("select app_desk_action($1,'reverse',$2,'Wrong amount','',null)", [staff.admin, id]), undone = async id => one("select taken_by, handover_due due, handed_over_at is not null handed, amount_paise::int amount from payments where reversal_of=$1", [id]);
  await reverse(all[0].id); assert.deepEqual(await undone(all[0].id), { taken_by: "leader", due: true, handed: true, amount: -60000 });
  const d = await approve(await submit("sa")); await pay("tl", d, 100000); const [held] = await rows(d); await reverse(held.id); assert.equal((await undone(held.id)).handed, false); await assert.rejects(got("cashier", held.id), /reversed/);
  assert.equal((await one("select handover_waiting(p) w from payments p where id=$1", [held.id])).w, false); await pay("cashier", d, 100000); assert.equal((await row(d)).status, "paid");
  // Insurance: accounts and the cashier record either share, a leader neither. Ordinary bills stay with the cashier.
  for (const [customer, insurer] of [["accounts", "cashier"], ["cashier", "accounts"]]) { const i = await approve(await submit("sa"), "insurance"); await assert.rejects(pay("tl", i, 100), /Only payments on credit/); await assert.rejects(pay("cashier", i, 60000, "Cash", "insurer"), /Cash is not valid/); await assert.rejects(pay(insurer, i, 60001, "Cheque", "insurer"), /exceeds/);
    await pay(customer, i, 40000); await pay(insurer, i, 60000, "Cheque", "insurer"); assert.equal((await row(i)).status, "paid"); }
  const plain = await submit("sa"); for (const who of ["accounts", "tl"]) await assert.rejects(pay(who, plain, 100000), /ordinary bills/, who); await assert.rejects(pay("cashier", plain, 100000, "Cheque", "insurer"), /exceeds/); await pay("cashier", plain, 100000);
  // A BP Manager records BP credit.
  const e = await approve(await submit("bp")); await pay("payBpm", e, 100000); assert.deepEqual((await rows(e)).map(p => [p.taken_by, p.due]), [["leader", true]]);
  // The people involved can see who took it.
  for (const who of ["tl", "cashier", "accounts"]) assert.equal((await snapshot(who)).payments.find(p => p.id === all[1].id)?.handed_over_to, staff.cashier, who);
  for (const role of ["anon", "authenticated"]) assert.equal((await one("select bool_or(has_function_privilege($1,oid,'execute')) p from pg_proc where proname in ('app_confirm_handover','handover_waiting','app_settle_bills')", [role])).p, false);
});
await check_("a General Manager is the only one who cancels in the branch, approves every department, and takes no money", async () => {
  const branch = (await one("insert into branches(code,name) values('GMM1','GMM1') returning id")).id;
  const account = async (key, role) => { staff[key] = (await one("select app_staff_account($1,'create_staff',null,$6,$2,$3,$4,null,$5) id", [staff.admin, "g_" + key.toLowerCase(), key, role, branch, "scrypt$32768$8$3$" + "0".repeat(32) + "$" + "0".repeat(128)])).id; };
  for (const [key, role] of [["gSa", "service_advisor"], ["gBp", "service_advisor_bp"], ["gAcc", "accessories"], ["gCs", "counter_sale"], ["gCash", "cashier"], ["gGm", "general_manager"], ["gTl", "team_leader"], ["gSm", "service_manager"], ["gBptl", "bp_team_leader"]]) await account(key, role);
  const flags = key => one("select role, manager, general_manager gm, can_approve from profiles where id=$1", [staff[key]]);
  assert.deepEqual(await flags("gGm"), { role: "team_leader", manager: false, gm: true, can_approve: true }); assert.equal((await flags("gTl")).gm, false);
  await assert.rejects(account("gGm2", "general_manager"), /already has an active General Manager/); await assert.rejects(account("gTl2", "team_leader"), /one_active_team_leader/);
  await db.query("select app_set_accessories_canceller($1,$2,true)", [staff.admin, staff.gAcc]); await db.query("select app_set_counter_sale_canceller($1,$2,true)", [staff.admin, staff.gCs]);
  const only_ = async (b, who = ["gTl", "gSm", "gBptl", "gAcc", "gCs", "admin"]) => { for (const w of who) await assert.rejects(cancel(w, b), /Only the General Manager|not authorised/, w); };
  for (const by of ["gSa", "gBp", "gAcc", "gCs"]) {
    const b = await submit(by); assert.equal((await seen("gGm", b))?.cancel_by, "general_manager", by); await only_(b);
    await assert.rejects(cancel("tl", b), /not found in your branch/); await cancel("gGm", b); assert.equal((await row(b)).cancelled_by, staff.gGm); assert.ok(await seen("gGm", b), "a cancelled bill stays listed");
  }
  // Drafts of other departments and other branches stay out of sight.
  assert.equal(await seen("gGm", await draft("gAcc")), undefined); const elsewhere = await submit("acc1"); assert.equal(await seen("gGm", elsewhere), undefined); await assert.rejects(cancel("gGm", elsewhere), /not found in your branch/);
  // Credit from every department, signed with the title; the person who approved cannot record the money.
  for (const by of ["gSa", "gBp", "gAcc"]) { const b = await submit(by); await credit([b]); await step(by, "submit_request", b); const s = await caseOf(b); await step("gGm", "approve_request", b, { kind: "credit", details: s.details, entries: s.proposal });
    assert.equal((await caseOf(b)).approved_title, "General Manager"); await assert.rejects(collect([b], "gGm"), /does not record payments/); await collect([b], "gTl"); await assert.rejects(cancel("gGm", b), /Money has been collected/); }
  // A replaced bill alerts the General Manager's phone and nobody else's.
  for (const key of ["gGm", "gTl", "gBptl", "gCs"]) await db.query("insert into push_subscriptions(staff_id,endpoint,p256dh,auth,session_hash) values($1,$2,'k','a','s')", [staff[key], "https://push.test/" + key]);
  const old = await submit("gSa", { amount: 77000 }), next = await submit("gSa", { amount: 77000 }); await db.query("update bills set replaces_bill_id=$1 where id=$2", [old.id, next.id]);
  const asked = (await one("select app_push_cancellations($1) r", [next.upload])).r; assert.deepEqual(asked.map(a => a.phones.map(p => p.endpoint)), [["https://push.test/gGm"]]);
  await assert.rejects(db.query("select app_keep_bill($1,$2)", [staff.gTl, old.id]), /Only the General Manager/); await db.query("select app_keep_bill($1,$2)", [staff.gGm, old.id]); assert.equal((await row(next)).replaces_bill_id, null);
  // Turned off, the department rules return; a change of role clears the mark.
  await db.query("select app_staff_account($1,'toggle_staff',$2,null,null,null,null,false,null)", [staff.admin, staff.gGm]); await assert.rejects(cancel("gGm", old)); await cancel("gTl", old); await cancel("gAcc", await submit("gAcc"));
  await db.query("select app_staff_account($1,'change_role',$2,null,null,null,'cashier',null,null)", [staff.admin, staff.gGm]); assert.equal((await flags("gGm")).gm, false);
  await db.query("select app_staff_account($1,'change_role',$2,null,null,null,'general_manager',null,null)", [staff.admin, staff.gTl]); assert.deepEqual(await flags("gTl"), { role: "team_leader", manager: false, gm: true, can_approve: true });
  await assert.rejects(db.query("select app_staff_account($1,'create_staff',null,'x','g_none','None','general_manager',null,null)", [staff.admin]), /branch is required/);
});
console.log(passed + " passed" + (process.exitCode ? ", with failures" : "")); process.exit();
