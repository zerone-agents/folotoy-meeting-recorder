/* Drive the production decoder/transaction/encoder from the Python Agent.
 * NVS, external validation and identity access are isolated test doubles. */
#define main service_unit_suite
#include "test_service_txn.c"
#undef main
#include "mbedtls/sha256.h"
static int hash_wire(void *u,const uint8_t *data,size_t n,uint8_t hash[32])
{(void)u;return mbedtls_sha256(data,n,hash,0);}
int init_wire(void)
{
    setup(false);
    memset(store.len,0,sizeof store.len);
    ctx.digest=hash_wire;
    uint8_t install[16],identity_bytes[16];
    memset(install,0x11,16);
    memset(identity_bytes,0x22,16);
    return meeting_service_initialize(&ctx,install,identity_bytes,1,NULL,0);
}
int send_wire(const uint8_t *buf,size_t n,uint8_t reply[109],int reject)
{
    meeting_service_request r;
    meeting_service_result v;
    store.reject=reject;
    if(meeting_service_decode(buf,n,&r))return -1;
    int rc=meeting_service_step(&ctx,&r,&v);
    if(rc)return rc;
    return meeting_service_encode(&r,&v,reply);
}
