import {test} from 'node:test';import {strict as a} from 'node:assert';
import {groupRecordings,affectedAutomaticRecords} from '../src/collections/grouping.mjs';
const rec=(id,start,extra={})=>({id,owner:'d',recorded_at:1796000000+start,time_trust:'trusted',duration_ms:60000,...extra});
test('trusted gap includes 300 but excludes 301',()=>{
 a.deepEqual(groupRecordings([rec('b',360),rec('a',0)]),[{recordingIds:['a','b']}]);
 a.equal(groupRecordings([rec('a',0),rec('b',361)]).length,2);
 for(const extra of [{owner:'other'},{time_trust:'unverified'},{time_trust:'uncalibrated'},{duration_ms:null},{manual_managed:1}])a.equal(groupRecordings([rec('a',0),rec('b',60,extra)]).length,2);
 a.equal(groupRecordings([rec('a',0),rec('b',59)]).length,2);
 a.equal(groupRecordings([rec('a',0),rec('b',0)]).length,2);
});
test('overlap and equal-start ambiguity cannot create a chain through one ambiguous member',()=>{
 const groups=groupRecordings([rec('a',0),rec('b',0),rec('c',60)]);a.equal(groups.length,3);
 a.equal(groupRecordings([rec('a',0,{duration_ms:120000}),rec('b',30),rec('c',90)]).length,3);
 a.deepEqual(groupRecordings([rec('a',0),rec('b',60),rec('c',120)]),[{recordingIds:['a','b','c']}]);
});
test('unknown duration cannot hide trusted same-start ambiguity in either ID order',()=>{
 for(const [unknown,known] of [['a','b'],['b','a']])a.equal(groupRecordings([rec(unknown,0,{duration_ms:null}),rec(known,0),rec('c',60)]).length,3);
});

const S=1796000000;
const ended=(id,start,end,extra={})=>rec(id,start,{duration_ms:20000,ended_at:S+end,collection_id:id,...extra});
test('observed end includes a long pause in gap, overlap and affected-component decisions',()=>{
 const A=ended('A',0,380),B=ended('B',440,460);
 a.deepEqual(groupRecordings([A,B]),[{recordingIds:['A','B']}]);
 a.equal(groupRecordings([{...A,ended_at:null},B]).length,2);
 a.deepEqual([...affectedAutomaticRecords([A,B],['B'])],['A','B']);
 a.equal(groupRecordings([A,ended('B',300,400)]).length,2);
 for(const gap of [0,300,301])a.equal(groupRecordings([A,ended('B',380+gap,400+gap)]).length,gap===301?2:1);
 a.equal(groupRecordings([A,ended('B',0,20)]).length,2);
 a.equal(groupRecordings([A,{...B,manual_managed:1}]).length,2);
 a.equal(groupRecordings([A,{...B,owner:'other'}]).length,2);
 a.equal(groupRecordings([A,{...B,ended_at:'bad'}]).length,2);
});
test('observed end traverses midnight and a late bridge without touching unrelated collections',()=>{
 const base=Date.parse('2026-12-01T23:59:50Z')/1000;
 const A={...ended('A',0,380),recorded_at:base,ended_at:base+380};
 const B={...ended('B',440,460),recorded_at:base+440,ended_at:base+460};
 const C={...ended('C',760,780),recorded_at:base+760,ended_at:base+780};
 const Z={...ended('Z',20000,20020),recorded_at:base+20000,ended_at:base+20020};
 a.deepEqual(groupRecordings([C,A,B,Z]),[{recordingIds:['A','B','C']},{recordingIds:['Z']}]);
 a.deepEqual([...affectedAutomaticRecords([A,B,C,Z],['B'])],['A','B','C']);
});
