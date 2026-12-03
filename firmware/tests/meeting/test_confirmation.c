#include "meeting_confirmation.h"
#include <assert.h>
#include <string.h>

typedef struct { uint8_t data[MEETING_CONFIRMATION_SIZE]; int present, read_error, write_mode; size_t length; } fixture;
static int read_slot(void *p,uint8_t *out,size_t capacity,size_t *length) {
    fixture *f=p;if(f->read_error)return -1;if(!f->present)return 1;assert(capacity>=f->length);memcpy(out,f->data,f->length);*length=f->length;return 0;
}
static bool write_slot(void *p,const uint8_t *data,size_t length) {
    fixture *f=p;if(f->write_mode==1)return false;assert(length==sizeof(f->data));memcpy(f->data,data,length);f->length=length;f->present=1;
    if(f->write_mode==2){f->data[20]^=1;return true;}
    return f->write_mode!=3; /* commit may have happened despite an error */
}
static uint32_t crc32(const uint8_t *p,size_t n){uint32_t c=~0u;for(size_t i=0;i<n;i++){c^=p[i];for(unsigned j=0;j<8;j++)c=(c>>1)^(0xedb88320u&(0u-(c&1u)));}return ~c;}
static void put_crc(uint8_t *p,size_t at){uint32_t c=crc32(p,at);for(unsigned i=0;i<4;i++)p[at+i]=(uint8_t)(c>>(8*i));}
int main(void) {
    meeting_confirmation expected={.file_id=42,.source_sha256={1},.manifest={.count=2,.bytes=4100,.digest={2},.reason=3}};
    memcpy(expected.manifest.id,"12345678-1234-4123-8123-123456789abc",37);
    meeting_snapshot snapshot={.valid_end=4100,.reason=3,.source_sha256={1},
        .meeting_id={0x12,0x34,0x56,0x78,0x12,0x34,0x41,0x23,0x81,0x23,0x12,0x34,0x56,0x78,0x9a,0xbc}};
    assert(meeting_confirmation_matches_snapshot(&expected,&snapshot));
    snapshot.reason=0;assert(!meeting_confirmation_matches_snapshot(&expected,&snapshot));snapshot.reason=3;
    snapshot.meeting_id[0]^=1;assert(!meeting_confirmation_matches_snapshot(&expected,&snapshot));snapshot.meeting_id[0]^=1;
    fixture f={0};meeting_confirmation_io io={&f,read_slot,write_slot};meeting_confirmation out;
    assert(meeting_confirmation_load(&io,&out)==MEETING_CONFIRMATION_EMPTY);
    f.write_mode=1;assert(!meeting_confirmation_commit(&io,&expected));assert(!f.present);
    f.write_mode=2;assert(!meeting_confirmation_commit(&io,&expected));
    assert(meeting_confirmation_load(&io,&out)==MEETING_CONFIRMATION_ERROR);
    assert(!meeting_confirmation_commit(&io,&expected)); /* corruption is never overwritten */
    f.present=0;f.write_mode=3;assert(!meeting_confirmation_commit(&io,&expected));
    assert(meeting_confirmation_load(&io,&out)==MEETING_CONFIRMATION_OK);
    assert(meeting_receipt_matches(&out.manifest,&expected.manifest,true));
    assert(out.file_id==42&&!memcmp(out.source_sha256,expected.source_sha256,32));
    assert(!memcmp(f.data,"MCF2",4));
    f.write_mode=0;assert(meeting_confirmation_commit(&io,&expected)); /* re-commit after ambiguous write */
    meeting_confirmation different=expected;different.source_sha256[0]=3;
    assert(!meeting_confirmation_commit(&io,&different));
    f.read_error=1;assert(meeting_confirmation_load(&io,&out)==MEETING_CONFIRMATION_ERROR);
    assert(!meeting_confirmation_commit(&io,&expected));
    f.read_error=0;f.write_mode=0;
    /* An old durable unknown-end receipt is accepted and normalized to MCF2. */
    assert(meeting_confirmation_encode(&expected,f.data));memcpy(f.data,"MCF1",4);put_crc(f.data,136);f.length=140;
    assert(meeting_confirmation_load(&io,&out)==MEETING_CONFIRMATION_OK&&!out.manifest.ended_at_present);
    meeting_confirmation known=expected;known.manifest.recorded_at_present=true;known.manifest.recorded_at=1796000000;known.manifest.time_trust=2;known.manifest.ended_at_present=true;known.manifest.ended_at=1796000380;
    assert(!meeting_confirmation_commit(&io,&known));
    assert(meeting_confirmation_commit(&io,&expected)&&f.length==148&&!memcmp(f.data,"MCF2",4));
    f.present=0;assert(meeting_confirmation_commit(&io,&known));assert(meeting_confirmation_load(&io,&out)==MEETING_CONFIRMATION_OK&&out.manifest.ended_at==1796000380);
    known.manifest.ended_at++;assert(!meeting_confirmation_commit(&io,&known));known.manifest.ended_at--;
    assert(!meeting_confirmation_decode(f.data,140,&out));
    f.data[131]=0;put_crc(f.data,144);assert(meeting_confirmation_load(&io,&out)==MEETING_CONFIRMATION_ERROR);
    assert(meeting_confirmation_encode(&known,f.data));f.data[132]=1;put_crc(f.data,144);assert(meeting_confirmation_load(&io,&out)==MEETING_CONFIRMATION_ERROR);
    assert(meeting_confirmation_encode(&known,f.data));f.data[136]^=1;assert(meeting_confirmation_load(&io,&out)==MEETING_CONFIRMATION_ERROR);
    return 0;
}
