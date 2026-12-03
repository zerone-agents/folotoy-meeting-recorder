#include "meeting_upload_protocol.h"
#include "meeting_receipt_json.h"
#include <assert.h>
#include <stdio.h>
#include <string.h>
static meeting_manifest expected;static int step,scenario;
bool meeting_upload_manifest(FILE *f,const meeting_snapshot *s,const meeting_recording_time *time,meeting_manifest *out){(void)f;(void)s;(void)time;*out=expected;return true;}
bool meeting_upload_manifest_cancel(FILE *f,const meeting_snapshot *s,const meeting_recording_time *time,meeting_manifest *out,meeting_cancel_fn cancelled,void *ctx){if(cancelled&&cancelled(ctx))return false;return meeting_upload_manifest(f,s,time,out);}
bool meeting_upload_chunk(FILE *f,const meeting_snapshot *s,uint32_t seq,uint8_t *buf,size_t cap,size_t *len,uint8_t hash[32]){(void)f;(void)s;(void)seq;assert(cap>=3);memcpy(buf,"abc",3);memset(hash,7,32);*len=3;return true;}
static bool cancelled(void *ctx){(void)ctx;return false;}
static bool request(void *ctx,const char *method,const char *path,const char *type,const char *sha,const uint8_t *body,size_t body_len,int *status,char *response,size_t cap,size_t *len){(void)ctx;(void)type;(void)sha;(void)body;(void)body_len;if(!strcmp(method,"GET")&&strstr(path,"chunks-window")){if(scenario==5||scenario==6){int n=snprintf(response,cap,"{\"id\":\"%s\",\"first\":0,\"chunks\":[{\"seq\":0,\"size\":%d,\"digest\":\"0707070707070707070707070707070707070707070707070707070707070707\",\"valid\":true}]}",expected.id,scenario==6?4:3);assert(n>0&&(size_t)n<cap);*len=(size_t)n;*status=200;}else{*status=404;*len=0;}return true;}if(!strcmp(method,"GET")&&!strstr(path,"repair-status")){*status=404;*len=0;return true;}step++;*status=step==1?201:200;if(step==4&&scenario>=3){assert(!strcmp(method,"GET"));int n=snprintf(response,cap,"{\"id\":\"%s\",\"overall\":\"failed\",\"expectedCount\":1,\"missingCount\":%d,\"damagedSequences\":[0]}",expected.id,scenario==4?1:0);assert(n>0&&(size_t)n<cap);*len=(size_t)n;return true;}if(step==5&&scenario>=3){assert(!strcmp(method,"PUT"));memcpy(response,"{}",2);*len=2;return true;}if((step==3&&scenario<3)||(step==6&&(scenario==3||scenario==4))||(step==2&&scenario==5)){assert(!strcmp(method,"POST"));if(scenario==1)return false;int n=snprintf(response,cap,"{\"id\":\"%s\",\"committed\":true,\"manifest\":{\"count\":%d,\"bytes\":100,\"digest\":\"0707070707070707070707070707070707070707070707070707070707070707\",\"reason\":\"interrupted\",\"recordedAt\":null,\"timeTrust\":\"uncalibrated\"}}",expected.id,scenario==2?2:1);assert(n>0&&(size_t)n<cap);*len=(size_t)n;}else if(step==3&&scenario>=3){*status=409;const char *error="{\"error\":\"integrity\"}";*len=strlen(error);memcpy(response,error,*len);}else{assert(cap>=2);memcpy(response,"{}",2);*len=2;}return true;}

static int end_case,v1_commits;
static bool request_end(void *ctx,const char *method,const char *path,const char *type,const char *sha,const uint8_t *body,size_t body_len,int *status,char *response,size_t cap,size_t *len){
 (void)ctx;(void)type;(void)sha;int n=0;*status=200;
 if(strstr(path,"/finalize")){
  if(!strstr(path,"/finalize/v2"))v1_commits++;
  assert(!strcmp(method,"POST")&&body_len&&strstr((const char *)body,"\"endedAt\":1795000380"));
  if(end_case==4||end_case==5){*status=404;n=snprintf(response,cap,"%s",end_case==4?"404 Not Found":"{\"error\":\"not_found\"}");}
  else {
   const char *extra=end_case==1?"":end_case==2?",\"endedAt\":1795000380,\"end\\u0065dAt\":1795000380":end_case==3?",\"endedAt\":1795000381":",\"endedAt\":1795000380";
   n=snprintf(response,cap,"{\"id\":\"%s\",\"committed\":true,\"manifest\":{\"count\":1,\"bytes\":100,\"digest\":\"0707070707070707070707070707070707070707070707070707070707070707\",\"reason\":\"interrupted\",\"recordedAt\":1795000000,\"timeTrust\":\"trusted\"%s}}",expected.id,extra);
  }
 }else if(!strcmp(method,"GET"))n=snprintf(response,cap,"{\"id\":\"%s\",\"first\":0,\"chunks\":[]}",expected.id);
 else {*status=201;n=snprintf(response,cap,"{}");}
 assert(n>0&&(size_t)n<cap);*len=(size_t)n;return true;
}
static void test_end_receipts(FILE *f,const meeting_snapshot *s){
 expected.recorded_at_present=true;expected.recorded_at=1795000000;expected.time_trust=2;expected.ended_at_present=true;expected.ended_at=1795000380;
 meeting_upload_transport transport={NULL,cancelled,request_end};
 for(end_case=0;end_case<6;end_case++){
  expected.id[35]=(char)('a'+end_case);v1_commits=0;
  const meeting_upload_result want=end_case==0?MEETING_UPLOAD_CONFIRMED:end_case==4?MEETING_UPLOAD_UNSUPPORTED:MEETING_UPLOAD_FAILED;
  assert(meeting_upload_run(f,s,&expected,&transport)==want);assert(v1_commits==0);
 }
}
int main(void){memcpy(expected.id,"12345678-1234-4123-8123-123456789abc",37);expected.count=1;expected.bytes=100;expected.reason=3;memset(expected.digest,7,32);meeting_upload_transport t={NULL,cancelled,request};meeting_snapshot s={0};FILE *f=tmpfile();assert(f);assert(meeting_upload_run(f,&s,&expected,&t)==MEETING_UPLOAD_CONFIRMED);step=0;scenario=1;expected.id[35]='1';assert(meeting_upload_run(f,&s,&expected,&t)==MEETING_UPLOAD_FAILED);step=0;scenario=0;expected.id[35]='0';assert(meeting_upload_run(f,&s,&expected,&t)==MEETING_UPLOAD_CONFIRMED);step=0;scenario=2;expected.id[35]='2';assert(meeting_upload_run(f,&s,&expected,&t)==MEETING_UPLOAD_FAILED);step=0;scenario=3;expected.id[35]='3';assert(meeting_upload_run(f,&s,&expected,&t)==MEETING_UPLOAD_CONFIRMED&&step==6);step=0;scenario=4;expected.id[35]='4';assert(meeting_upload_run(f,&s,&expected,&t)==MEETING_UPLOAD_FAILED&&step==4);step=0;scenario=5;expected.id[35]='5';assert(meeting_upload_run(f,&s,&expected,&t)==MEETING_UPLOAD_CONFIRMED&&step==2);step=0;scenario=6;expected.id[35]='6';assert(meeting_upload_run(f,&s,&expected,&t)==MEETING_UPLOAD_FAILED&&step==1);test_end_receipts(f,&s);fclose(f);return 0;}
