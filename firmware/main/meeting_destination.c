#define _POSIX_C_SOURCE 200809L
#include "meeting_destination.h"
#include <dirent.h>
#include <errno.h>
#include <stdio.h>
#include <string.h>
#include <unistd.h>
#include <sys/stat.h>
#ifdef ESP_PLATFORM
#include "esp_littlefs.h"
#include "sc_store.h"
#include "freertos/FreeRTOS.h"
#define DEST_DIR "/lfs"
static portMUX_TYPE mutex=portMUX_INITIALIZER_UNLOCKED;
#define LOCK() portENTER_CRITICAL(&mutex)
#define UNLOCK() portEXIT_CRITICAL(&mutex)
#else
#ifdef SC_STORE_BASE_PATH
#define DEST_DIR SC_STORE_BASE_PATH
#else
#define DEST_DIR "."
#endif
#define LOCK() ((void)0)
#define UNLOCK() ((void)0)
#endif

static meeting_destination_target active;
static bool nonzero(const uint8_t *p,size_t n)
{
    while(n--) if(*p++)return true;
    return false;
}
void meeting_destination_activate(uint64_t generation,const uint8_t digest[32])
{
    meeting_destination_target next={0};
    if(generation&&digest&&nonzero(digest,32)){
        next.generation=generation;
        memcpy(next.digest,digest,32);
    }
    LOCK();
    active=next;
    UNLOCK();
}
static meeting_destination_target target(void)
{
    LOCK();
    meeting_destination_target t=active;
    UNLOCK();
    return t;
}
uint64_t meeting_destination_generation(void){return target().generation;}

/* Explicit little-endian format, stored atomically outside the audio catalog. */
enum { SIZE=188 };
static uint32_t crc(const uint8_t *p,size_t count)
{
    uint32_t c=~0u;
    for(unsigned i=0;i<count;i++){
        c^=p[i];
        for(unsigned j=0;j<8;j++)c=(c>>1)^(0xedb88320u&(0u-(c&1u)));
    }
    return ~c;
}
static void put(uint8_t *p,uint64_t v,unsigned n)
{
    while(n--){*p++=(uint8_t)v;v>>=8;}
}
static uint64_t get(const uint8_t *p,unsigned n)
{
    uint64_t v=0;
    while(n)v=(v<<8)|p[--n];
    return v;
}
static void path_for(uint32_t id,char *path)
{
    snprintf(path,64,DEST_DIR "/.dst-%08lx",(unsigned long)id);
}
static bool read_bytes(uint32_t id,uint8_t b[SIZE])
{
    char path[64];
    path_for(id,path);
    FILE *file=fopen(path,"rb");
    if(!file)return false;
    bool ok=fread(b,1,SIZE,file)==SIZE&&fgetc(file)==EOF&&!ferror(file);
    return fclose(file)==0&&ok;
}
bool meeting_destination_read(uint32_t id,meeting_destination_record *out)
{
    uint8_t b[SIZE];
    if(!id||!out||!read_bytes(id,b)||(memcmp(b,"MDS1",4)&&memcmp(b,"MDC1",4))||get(b+4,4)!=id||get(b+184,4)!=crc(b,SIZE-4))return false;
    *out=(meeting_destination_record){.file_id=id,.complete=b[2]=='C',.source=get(b+8,8),.generation=get(b+16,8)};
    memcpy(out->recording,b+24,16);
    memcpy(out->upload,b+40,16);
    memcpy(out->origin,b+56,32);
    memcpy(out->target,b+88,32);
    memcpy(out->source_hash,b+120,32);
    memcpy(out->projection,b+152,32);
    return nonzero(out->recording,16)&&nonzero(out->upload,16)&&(out->source==UINT64_MAX||out->generation>=out->source)&&
        !!out->generation==nonzero(out->target,32)&&
        (out->source!=0&&out->source!=UINT64_MAX)==nonzero(out->origin,32);
}
static bool room(void)
{
#ifdef ESP_PLATFORM
    size_t total,used;
    /* Keep the audio reserve plus room for LittleFS copy-on-write. */
    if(esp_littlefs_info("storage",&total,&used)!=ESP_OK||used>=total||
       total-used<(SC_STORE_MIN_FREE_KB+16u)*1024u)return false;
#endif
    return true;
}
static bool replace(const char *path,const uint8_t *b,size_t size)
{
    char temp[68];
    snprintf(temp,sizeof(temp),"%s.tmp",path);
    FILE *f=fopen(temp,"wb");
    if(!f)return false;
    bool ok=fwrite(b,1,size,f)==size&&fflush(f)==0&&fsync(fileno(f))==0;
    if(fclose(f)||!ok||rename(temp,path)){unlink(temp);return false;}
    return true;
}
static bool persist(const meeting_destination_record *r)
{
    if(!room())return false;
    uint8_t b[SIZE]={0},actual[SIZE];
    memcpy(b,r->complete?"MDC1":"MDS1",4);
    put(b+4,r->file_id,4);
    put(b+8,r->source,8);
    put(b+16,r->generation,8);
    memcpy(b+24,r->recording,16);
    memcpy(b+40,r->upload,16);
    memcpy(b+56,r->origin,32);
    memcpy(b+88,r->target,32);
    memcpy(b+120,r->source_hash,32);
    memcpy(b+152,r->projection,32);
    put(b+184,crc(b,SIZE-4),4);
    char path[64];
    path_for(r->file_id,path);
    if(!replace(path,b,SIZE))return false;
    return read_bytes(r->file_id,actual)&&!memcmp(b,actual,SIZE);
}
void meeting_destination_complete(uint32_t id)
{
    /* Called after verified remote outcome and removal of audio. Keep the
     * remote ID for metadata retirement on reboot. Failure retains the proof. */
    meeting_destination_record r;
    if(meeting_destination_read(id,&r)&&nonzero(r.projection,32)){
        r.complete=true;
        (void)persist(&r);
    }
}
void meeting_destination_retire(uint32_t id)
{
    char path[64];
    path_for(id,path);
    (void)unlink(path);
}
static bool absent(uint32_t id)
{
    struct stat st;
    char path[64];
    path_for(id,path);
    return stat(path,&st)!=0&&errno==ENOENT;
}
bool meeting_destination_freeze(uint32_t id,const uint8_t recording[16])
{
    if(!id||!recording||!nonzero(recording,16)||!absent(id))return false;
    meeting_destination_target t=target();
    meeting_destination_record r={.file_id=id,.source=t.generation,.generation=t.generation};
    memcpy(r.recording,recording,16);
    memcpy(r.upload,recording,16);
    memcpy(r.origin,t.digest,32);
    memcpy(r.target,t.digest,32);
    return persist(&r);
}
static bool matches(const meeting_destination_target *t,const meeting_destination_record *r)
{
    return !r->complete&&t&&t->generation&&t->generation==r->generation&&!memcmp(t->digest,r->target,32);
}
bool meeting_destination_allows(const meeting_destination_target *t,uint32_t id,uint64_t generation)
{
    meeting_destination_record r;
    return t&&generation==t->generation&&meeting_destination_read(id,&r)&&matches(t,&r);
}
bool meeting_destination_current(uint32_t id)
{
    meeting_destination_target t=target();
    return meeting_destination_allows(&t,id,t.generation);
}
bool meeting_destination_native(uint32_t id)
{
    meeting_destination_target t=target();
    meeting_destination_record r;
    return meeting_destination_read(id,&r)&&matches(&t,&r)&&r.source==r.generation;
}
bool meeting_destination_migrate(uint32_t id,const meeting_snapshot *snap,uint64_t source,
    uint64_t generation,const uint8_t digest[32],const uint8_t upload[16])
{
    meeting_destination_target t=target();
    meeting_destination_record r;
    if(!id||!snap||!digest||!upload||!nonzero(upload,16)||!nonzero(snap->source_sha256,32)||
       !nonzero(snap->meeting_id,16)||!generation||generation!=t.generation||
       (source!=UINT64_MAX&&generation<=source)||memcmp(t.digest,digest,32))return false;
    if(!meeting_destination_read(id,&r)){
        if(source!=UINT64_MAX||!absent(id))return false;
        r=(meeting_destination_record){.file_id=id,.source=source};
        memcpy(r.recording,snap->meeting_id,16);
    }
    if(r.complete||r.source!=source||r.generation>generation||
       memcmp(r.recording,snap->meeting_id,16)||!memcmp(r.recording,upload,16)||
       (nonzero(r.source_hash,32)&&memcmp(r.source_hash,snap->source_sha256,32)))return false;
    if(r.generation==generation)return matches(&t,&r)&&!memcmp(r.upload,upload,16);
    if(!memcmp(r.upload,upload,16))return false;
    r.generation=generation;
    memcpy(r.upload,upload,16);
    memcpy(r.target,digest,32);
    memcpy(r.source_hash,snap->source_sha256,32);
    memset(r.projection,0,32);
    return persist(&r);
}
bool meeting_destination_view(uint32_t id,const meeting_snapshot *snap,meeting_snapshot *wire)
{
    meeting_destination_target t=target();
    meeting_destination_record r;
    if(!snap||!wire||!meeting_destination_read(id,&r)||!matches(&t,&r)||
       memcmp(r.recording,snap->meeting_id,16)||
       (nonzero(r.source_hash,32)&&memcmp(r.source_hash,snap->source_sha256,32)))return false;
    *wire=*snap;
    memcpy(wire->meeting_id,r.upload,16);
    return true;
}
bool meeting_destination_track(uint32_t id,const meeting_snapshot *wire,const uint8_t projection[32])
{
    meeting_destination_target t=target();
    meeting_destination_record r;
    if(!wire||!projection||!nonzero(projection,32)||!nonzero(wire->source_sha256,32)||
       !meeting_destination_read(id,&r)||!matches(&t,&r)||memcmp(wire->meeting_id,r.upload,16)||
       (nonzero(r.source_hash,32)&&memcmp(wire->source_sha256,r.source_hash,32)))return false;
    if(nonzero(r.projection,32))return !memcmp(r.projection,projection,32);
    memcpy(r.source_hash,wire->source_sha256,32);
    memcpy(r.projection,projection,32);
    return persist(&r);
}
bool meeting_destination_confirmable(uint32_t id,const meeting_snapshot *wire,const uint8_t projection[32])
{
    meeting_destination_target t=target();
    meeting_destination_record r;
    return wire&&projection&&nonzero(projection,32)&&meeting_destination_read(id,&r)&&matches(&t,&r)&&
        !memcmp(r.upload,wire->meeting_id,16)&&!memcmp(r.source_hash,wire->source_sha256,32)&&
        !memcmp(r.projection,projection,32);
}
static bool scan(uint64_t generation,const meeting_destination_target *t,
    bool (*save)(void *,const meeting_destination_record *),void *ctx)
{
    DIR *dir=opendir(DEST_DIR);
    if(!dir)return false;
    bool ok=false;
    for(;;){
        errno=0;
        struct dirent *e=readdir(dir);
        if(!e){ok=!errno;break;}
        if(strncmp(e->d_name,".dst-",5)||strlen(e->d_name)!=13)continue;
        unsigned long id;
        meeting_destination_record r;
        if(sscanf(e->d_name+5,"%8lx",&id)!=1||!meeting_destination_read(id,&r))break;
        if(!r.complete&&r.generation==generation&&((t&&!matches(t,&r))||
           (nonzero(r.projection,32)&&(!save||!save(ctx,&r)))))break;
    }
    return closedir(dir)==0&&ok;
}

static bool transferred(void *ctx,const meeting_destination_record *r)
{
    (void)ctx;
    return meeting_destination_staged(r,NULL);
}
bool meeting_destination_retirable(uint64_t generation)
{
    /* Recovery can run before the active generation has been loaded into RAM. */
    return generation&&scan(generation,NULL,transferred,NULL);
}
bool meeting_destination_handoff(uint64_t generation,
    bool (*save)(void *,const meeting_destination_record *),void *ctx)
{
    meeting_destination_target t=target();
    return generation&&generation==t.generation&&scan(generation,&t,save,ctx);
}

/* The current sidecar remains untouched until a service pointer commits.
 * A failed candidate leaves the old upload retryable. The next transfer of
 * the same upload atomically supersedes only the prior unactivated proof. */
enum { TRANSFER=SIZE+16+4 };
static void transfer_path(uint32_t id,uint64_t generation,char path[64])
{
    snprintf(path,64,DEST_DIR "/.old-%08lx-%016llx",(unsigned long)id,(unsigned long long)generation);
}
static bool load_transfer(const char *path,uint8_t b[TRANSFER])
{
    FILE *f=fopen(path,"rb");
    if(!f)return false;
    bool ok=fread(b,1,TRANSFER,f)==TRANSFER&&fgetc(f)==EOF&&!ferror(f);
    return !fclose(f)&&ok&&get(b+TRANSFER-4,4)==crc(b,TRANSFER-4);
}
bool meeting_destination_staged(const meeting_destination_record *r,const uint8_t attempt[16])
{
    uint8_t b[TRANSFER],current[SIZE];
    char path[64];
    transfer_path(r->file_id,r->generation,path);
    return load_transfer(path,b)&&read_bytes(r->file_id,current)&&!memcmp(current,b,SIZE)&&
           (!attempt||!memcmp(attempt,b+SIZE,16));
}
bool meeting_destination_stage(const meeting_destination_record *r,const uint8_t attempt[16])
{
    uint8_t b[TRANSFER];
    char path[64];
    if(!nonzero(attempt,16)||!room()||!read_bytes(r->file_id,b))return false;
    transfer_path(r->file_id,r->generation,path);
    memcpy(b+SIZE,attempt,16);
    put(b+TRANSFER-4,crc(b,TRANSFER-4),4);
    return replace(path,b,TRANSFER)&&meeting_destination_staged(r,attempt);
}
bool meeting_destination_settle(uint32_t id,uint64_t generation,const uint8_t recording[16],
    const uint8_t upload[16],const uint8_t projection[32],const uint8_t attempt[16])
{
    char path[64];
    uint8_t b[TRANSFER];
    transfer_path(id,generation,path);
    meeting_destination_record r;
    bool current=meeting_destination_read(id,&r)&&r.generation==generation;
    struct stat st;
    if(stat(path,&st))return errno==ENOENT&&(!current||!nonzero(r.projection,32));
    if(!load_transfer(path,b)||get(b+4,4)!=id||get(b+16,8)!=generation||
       memcmp(b+24,recording,16)||memcmp(b+40,upload,16)||memcmp(b+152,projection,32)||
       memcmp(b+SIZE,attempt,16))return false;
    if(current&&nonzero(r.projection,32)){
        if(!meeting_destination_staged(&r,attempt))return false;
        memset(r.projection,0,32);
        if(!persist(&r))return false;
    }
    return unlink(path)==0;
}
