import {test} from 'node:test';
import {strict as a} from 'node:assert';
import {normalizeRecordingTime,recordingTimeFitsDuration,recordingInterval} from '../src/recording-time.mjs';
const S=1796000000;
test('legacy absence is null but corruption is rejected',()=>{
 a.deepEqual(normalizeRecordingTime({}),{recordedAt:null,timeTrust:'uncalibrated',endedAt:null});
 a.deepEqual(normalizeRecordingTime({recordedAt:S,timeTrust:'trusted'}),{recordedAt:S,timeTrust:'trusted',endedAt:null});
 for(const endedAt of ['',String(S),false,NaN,Infinity,-1,0,S-1,4102444801,{},[]])a.equal(normalizeRecordingTime({recordedAt:S,timeTrust:'trusted',endedAt}),null);
 for(const timeTrust of ['unverified','uncalibrated',null,'bad'])a.equal(normalizeRecordingTime({recordedAt:S,timeTrust,endedAt:S+20}),null);
 a.equal(normalizeRecordingTime({timeTrust:'trusted',endedAt:S}),null);
 a.equal(normalizeRecordingTime({recordedAt:S+0.5,timeTrust:'trusted',endedAt:S+20}),null);
 a.deepEqual(normalizeRecordingTime({recordedAt:S,timeTrust:'unverified',endedAt:null}),{recordedAt:S,timeTrust:'unverified',endedAt:null});
});
test('audio duration tolerates two seconds only and session may exceed audio limit',()=>{
 const timing={recordedAt:S,timeTrust:'trusted',endedAt:S+18};
 a.equal(recordingTimeFitsDuration(timing,20),true);
 a.equal(recordingTimeFitsDuration({...timing,endedAt:S+17},20),false);
 a.equal(recordingTimeFitsDuration({...timing,endedAt:S+3600},1800),true);
 for(const invalid of [undefined,NaN,Infinity,-1,0])a.equal(recordingTimeFitsDuration(timing,invalid),false);
});
test('one interval helper uses device end, estimates absence, rejects corrupted values',()=>{
 const row={recorded_at:S,time_trust:'trusted',duration_ms:20000,ended_at:S+380};
 a.deepEqual(recordingInterval(row),{start:S,end:S+380,source:'device'});
 a.deepEqual(recordingInterval({...row,ended_at:null}),{start:S,end:S+20,source:'estimated'});
 a.deepEqual(recordingInterval({...row,ended_at:undefined}),{start:S,end:S+20,source:'estimated'});
 for(const ended_at of [S-1,S+17,'',String(S+380),NaN])a.equal(recordingInterval({...row,ended_at}),null);
 for(const bad of [{time_trust:'unverified'},{recorded_at:null},{duration_ms:null},{duration_ms:-1},{duration_ms:0},{duration_ms:1800001}])a.equal(recordingInterval({...row,...bad}),null);
});
