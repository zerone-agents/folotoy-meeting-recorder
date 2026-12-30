#include "nvs_storage.hpp"
#include <array>
#include <vector>
#include <cstdio>
#include <cassert>
#include <cstring>
using namespace nvs;
struct Flash : Partition {
    std::array<uint8_t,24576> bytes;
    int writes=0, erases=0, fail=-1;
    Flash(){bytes.fill(255);}
    const char *get_partition_name() override{return "nvs";}
    uint32_t get_address() override{return 0;}
    uint32_t get_size() override{return bytes.size();}
    bool get_readonly() override{return false;}
    esp_err_t read(size_t pos,void *out,size_t n) override{
        assert(pos+n<=bytes.size()); memcpy(out,bytes.data()+pos,n);return 0;
    }
    esp_err_t write(size_t pos,const void *in,size_t n) override{
        assert(pos+n<=bytes.size());
        if(fail==writes)return ESP_ERR_FLASH_OP_FAIL;
        ++writes;
        for(size_t i=0;i<n;i++)bytes[pos+i]&=static_cast<const uint8_t*>(in)[i];
        return 0;
    }
    esp_err_t read_raw(size_t p,void *b,size_t n) override{return read(p,b,n);}
    esp_err_t write_raw(size_t p,const void *b,size_t n) override{return write(p,b,n);}
    esp_err_t erase_range(size_t p,size_t n) override{
        assert(p+n<=bytes.size()&&!(p%4096)&&!(n%4096));
        if(fail==writes)return ESP_ERR_FLASH_OP_FAIL;
        ++writes;++erases;memset(bytes.data()+p,255,n);return 0;
    }
};
struct DB : Storage {
    DB(Flash &f):Storage(&f){assert(init(0,6)==0);}
    uint8_t ns(const char *name){
        uint8_t id;assert(!createOrOpenNamespace(name,true,id));return id;
    }
    int put(const char *key,size_t n,int seed,const char *group="service"){
        std::vector<uint8_t> data(n,seed);
        return writeItem(ns(group),ItemType::BLOB,key,data.data(),n);
    }
    void check(const char *key,size_t n,int seed,const char *group="service"){
        std::vector<uint8_t> data(n);
        assert(!readItem(ns(group),ItemType::BLOB,key,data.data(),n));
        assert(data==std::vector<uint8_t>(n,seed));
    }
    int cycle(int i){
        const char *dest=i%2?"slot1":"slot0";
        int rc=eraseItem(ns("service"),dest);
        if(rc&&rc!=ESP_ERR_NVS_NOT_FOUND)return rc;
        nvs_stats_t capacity={};
        assert(!fillStats(capacity));
        if(capacity.available_entries<235)return -2;
        if((rc=put("prep",216,i))||(rc=put(dest,5144,i)))return rc;
        check(dest,5144,i);
        return put("active",232,i);
    }
};
int run(bool upgraded){
    Flash initial;
    {
        DB db(initial);
        if(upgraded){
            assert(!db.put("active",6156,1,"meeting_config"));
            assert(!db.put("migration",292,1));
        }else{
            assert(!db.put("record",17,1,"meeting_init"));
            assert(!db.put("first",672,1,"meeting_wifi"));
            assert(!db.put("permit",160,1,"meeting_clock"));
        }
        assert(!db.put("anchor",108,1,"meeting_config"));
        assert(!db.put("floor",16,1,"meeting_clock"));
        assert(!db.put("identity",64,1,"meeting_mgmt"));
        assert(!db.put("rotation",128,1,"meeting_mgmt"));
        assert(!db.put("slot0",161,1,"meeting_wifi"));
        assert(!db.put("slot1",161,1,"meeting_wifi"));
        assert(!db.put("active",17,1,"meeting_wifi"));
        assert(!db.put("txn",57,1,"meeting_wifi"));
        for(auto key:{"a","b"}){
            assert(!db.put(key,88,1,"meeting_snap"));
            assert(!db.put(key,64,1,"meeting_delete"));
        }
        assert(!db.put("proof",148,1,"meeting_dproof"));
        for(auto key:{"a","b","c","d"})assert(!db.put(key,384,1));
        assert(!db.put("active",232,0));
    }
    Flash f=initial;
    int count=0;
    for(int i=1;i<=100;i++){
        Flash before=f;
        {
            DB db(f);
            int rc=db.cycle(i);
            if(rc){printf("cycle=%d failure=%x\n",i,rc);return 1;}
            nvs_stats_t stats={};assert(!db.fillStats(stats));
            if(i<=2||i==100)printf("cycle=%d used=%zu free=%zu erases=%d\n",i,stats.used_entries,stats.free_entries,f.erases);
        }
        if(i<=4)for(int cut=before.writes;cut<f.writes;cut++){
            Flash trial=before;trial.fail=cut;
            {DB db(trial);db.cycle(i);}
            trial.fail=-1;
            DB db(trial);
            uint8_t state[232];
            assert(!db.readItem(db.ns("service"),ItemType::BLOB,"active",state,sizeof state));
            assert(state[0]==i||state[0]==i-1);
            db.check("active",232,state[0]);
            if(state[0])db.check(state[0]%2?"slot1":"slot0",5144,state[0]);
            else if(upgraded)db.check("active",6156,1,"meeting_config");
            db.check("d",384,1);
            assert(!db.put("abort",232,i));
            ++count;
        }
        if(upgraded&&i==1){
            DB db(f);db.check("slot1",5144,i);
            assert(!db.eraseItem(db.ns("meeting_config"),"active"));
        }
    }
    printf("reopened write failures=%d\n",count);
    return 0;
}
int main(){
    puts("legacy");
    if(run(true))return 1;
    puts("first install");
    return run(false);
}
