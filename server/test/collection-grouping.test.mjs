import {test} from 'node:test';import {strict as a} from 'node:assert';
import {groupRecordings} from '../src/collections/grouping.mjs';
const rec=(id,start,extra={})=>({id,owner:'d',recorded_at:start,time_trust:'trusted',duration_ms:60000,...extra});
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
