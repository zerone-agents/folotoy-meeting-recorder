import {test} from 'node:test';import {strict as a} from 'node:assert';
import {parseFinalizeManifest} from '../src/upload-manifest.mjs';
test('flat manifest retains exact optional timing and legitimate whitespace',()=>{
 const m={count:1,bytes:100,digest:'a'.repeat(64),reason:'user',recordedAt:1796000000,timeTrust:'trusted',endedAt:1796000380};
 a.deepEqual(parseFinalizeManifest(JSON.stringify(m,null,2)),m);a.deepEqual(parseFinalizeManifest('{}'),{});
});
test('escaped duplicate endedAt is invalid even when identical',()=>{
 for(const text of [String.raw`{"endedAt":1796000380,"end\u0065dAt":1796000380}`,String.raw`{"count":1,"count":1}`,String.raw`{"reason":"endedAt","reason":"user"}`])a.throws(()=>parseFinalizeManifest(text),SyntaxError);
});
test('manifest parser bounds input and rejects nested, extra and malformed data',()=>{
 for(const text of ['null','[]','{"endedAt":{}}','{"endedAt":[]}','{"unknown":null}','{"__proto__":null}','{"endedAt":1e999}','{"endedAt":01}','{"endedAt":null,}','{"endedAt":null}{}','{"endedAt":"x}','{'+ ' '.repeat(8192)+'}'])a.throws(()=>parseFinalizeManifest(text),SyntaxError);
 a.deepEqual(parseFinalizeManifest(String.raw`{"reas\u006fn":"us\u0065r"}`),{reason:'user'});
});
