#define _DARWIN_C_SOURCE
#define _POSIX_C_SOURCE 200809L
#include "meeting_destination.h"
#include <assert.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

static bool saved(void *ctx,const meeting_destination_record *item)
{
    assert(item->generation==1 && item->file_id==2 && item->projection[0]==6);
    ++*(int *)ctx;
    return true;
}

int main(void)
{
    char dir[]="/tmp/destination.XXXXXX";
    assert(mkdtemp(dir) && !chdir(dir));
    uint8_t host[32]={1},other[32]={2},remote[16]={4},next[16]={5},digest[32]={6};
    meeting_snapshot snap={.meeting_id={3},.source_sha256={7}},wire;
    assert(!meeting_destination_current(99));
    assert(meeting_destination_freeze(1,snap.meeting_id));
    meeting_destination_activate(1,host);
    assert(!meeting_destination_current(1));
    assert(meeting_destination_freeze(2,snap.meeting_id));
    assert(!meeting_destination_freeze(2,snap.meeting_id));
    assert(meeting_destination_native(2));
    assert(meeting_destination_view(2,&snap,&wire));
    assert(meeting_destination_track(2,&wire,digest));
    assert(!meeting_destination_handoff(1,NULL,NULL));
    int count=0;
    assert(meeting_destination_handoff(1,saved,&count)&&count==1);
    meeting_destination_activate(2,host);
    assert(!meeting_destination_current(2));
    assert(!meeting_destination_retirable(1));
    assert(meeting_destination_retirable(2));
    assert(!meeting_destination_track(2,&wire,digest));
    assert(!meeting_destination_migrate(1,&snap,0,2,other,remote));
    assert(!meeting_destination_migrate(1,&snap,1,2,host,remote));
    assert(meeting_destination_migrate(1,&snap,0,2,host,remote));
    assert(meeting_destination_migrate(1,&snap,0,2,host,remote));
    assert(!meeting_destination_migrate(1,&snap,0,2,host,next));
    assert(meeting_destination_current(1)&&!meeting_destination_native(1));
    assert(meeting_destination_view(1,&snap,&wire)&&wire.meeting_id[0]==4);
    snap.source_sha256[0]++;
    assert(!meeting_destination_view(1,&snap,&wire));
    snap.source_sha256[0]--;
    meeting_destination_activate(3,other);
    assert(!meeting_destination_current(1));
    assert(!meeting_destination_migrate(1,&snap,0,3,other,remote));
    assert(meeting_destination_migrate(1,&snap,0,3,other,next));
    assert(!meeting_destination_track(1,&wire,digest));
    assert(!meeting_destination_migrate(3,&snap,0,3,other,next));
    assert(meeting_destination_migrate(3,&snap,UINT64_MAX,3,other,next));
    assert(!meeting_destination_native(3));
    assert(meeting_destination_view(3,&snap,&wire));
    assert(meeting_destination_track(3,&wire,digest));
    assert(!meeting_destination_handoff(3,NULL,NULL));
    meeting_destination_complete(3);
    assert(meeting_destination_handoff(3,NULL,NULL));
    assert(!meeting_destination_current(3));
    meeting_destination_retire(3);
    meeting_destination_activate(0,NULL);
    assert(!meeting_destination_current(1));
    assert(!unlink(".dst-00000001")&&!unlink(".dst-00000002")&&!chdir("/")&&!rmdir(dir));
}
