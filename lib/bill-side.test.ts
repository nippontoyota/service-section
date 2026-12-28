import test from 'node:test';
import assert from 'node:assert/strict';
import { demoSetMakesBills, hasTwoSides, isBillSide } from './bill-side';
import type { Snapshot, Staff } from './desk';

test('only a BP Manager can be given a bills side, and it is switched off and on again without a second one', () => {
 const staff=(id: string, role: Staff['role'], manager=false): Staff=>({id,staff_id:id,full_name:id,role,active:true,must_change_password:false,branch_id:null,manager});
 const admin=staff('admin','super_admin'), boss=staff('boss','bp_team_leader',true);
 let data: Snapshot={bills:[],payments:[],audit:[],as_of:'',staff:[admin,boss,staff('bptl','bp_team_leader'),staff('sm','team_leader',true)]};
 for(const id of ['bptl','sm','admin']) assert.throws(()=>demoSetMakesBills(data,admin,id,true),/BP Manager/);
 assert.throws(()=>demoSetMakesBills(data,boss,'boss',true),/Super admin/);
 assert.equal(hasTwoSides(boss),false);
 data=demoSetMakesBills(data,admin,'boss',true);
 const side=data.staff.find(p=>p.bills_for==='boss')!;
 assert.equal(side.role,'service_advisor_bp'); assert.ok(isBillSide(side)&&hasTwoSides(side)&&hasTwoSides(data.staff.find(p=>p.id==='boss')!));
 data=demoSetMakesBills(data,admin,'boss',false);
 assert.equal(hasTwoSides(data.staff.find(p=>p.id==='boss')!),false); assert.equal(data.staff.find(p=>p.id===side.id)!.active,false);
 data=demoSetMakesBills(data,admin,'boss',true);
 assert.deepEqual(data.staff.filter(p=>p.bills_for).map(p=>[p.id,p.active]),[[side.id,true]]);
});
