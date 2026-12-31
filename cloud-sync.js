/* Shared cloud state uses revision checks so simultaneous edits are never silently overwritten. */
(function(){
  'use strict';

  const APP_KEY='chemindo-kasir-v1',QRIS_KEY='chemindo-kasir-qris-v1';
  const BASE_HASH_KEY='kasir-cloud-base-hash-v1',REVISION_KEY='kasir-cloud-revision-v1',INIT_KEY='kasir-cloud-init-v1';
  const $=id=>document.getElementById(id);
  const gate=$('cloudGate');
  let mode='connecting',busy=false,conflict=null,pending=null,manualLocal=false;

  function panel(name){
    ['cloudBusy','cloudLogin','cloudEmpty','cloudConflict','cloudOffline'].forEach(id=>$(id).hidden=id!=='cloud'+name);
    gate.hidden=false;
  }
  function status(text,kind){
    const el=$('cloudStatus');
    el.textContent=text;
    el.className='cloud-status'+(kind?' '+kind:'');
  }
  function setLocalMode(message){
    mode='local';manualLocal=true;gate.hidden=true;
    status(message||'Mode lokal', 'local');
    $('cloudModeBtn').textContent='Hubungkan cloud';
    $('cloudModeBtn').hidden=false;
  }
  function safeLocalState(){
    try{
      const raw=localStorage.getItem(APP_KEY);
      if(!raw)return null;
      const value=JSON.parse(raw);
      if(!value||typeof value!=='object'||Array.isArray(value))return null;
      const state=Object.assign({},value);
      delete state.cart;
      state.qris=localStorage.getItem(QRIS_KEY)||null;
      return state;
    }catch(e){return null;}
  }
  function localCart(){
    try{
      const value=JSON.parse(localStorage.getItem(APP_KEY)||'null');
      return value&&Array.isArray(value.cart)?value.cart:[];
    }catch(e){return [];}
  }
  function stable(value){
    if(Array.isArray(value))return '['+value.map(stable).join(',')+']';
    if(value&&typeof value==='object')return '{'+Object.keys(value).sort().map(k=>JSON.stringify(k)+':'+stable(value[k])).join(',')+'}';
    return JSON.stringify(value);
  }
  async function hash(value){
    if(!window.crypto||!crypto.subtle)throw new Error('Peramban ini tidak mendukung sinkronisasi aman. Buka aplikasi melalui HTTPS.');
    const bytes=new TextEncoder().encode(stable(value));
    const result=await crypto.subtle.digest('SHA-256',bytes);
    return Array.from(new Uint8Array(result),b=>b.toString(16).padStart(2,'0')).join('');
  }
  async function request(path,options){
    const response=await fetch(path,Object.assign({credentials:'same-origin',cache:'no-store'},options||{}));
    let body={};
    try{body=await response.json();}catch(e){}
    if(!response.ok){
      const error=new Error(body.error||'Permintaan cloud gagal.');
      error.status=response.status;error.body=body;
      throw error;
    }
    return body;
  }
  function setBase(state,revision,stateHash){
    localStorage.setItem(BASE_HASH_KEY,stateHash);
    localStorage.setItem(REVISION_KEY,String(revision));
  }
  function currentBase(){
    return {hash:localStorage.getItem(BASE_HASH_KEY)||'',revision:Number(localStorage.getItem(REVISION_KEY)||0)};
  }
  function applyCloudState(state,revision,stateHash){
    const previous=safeLocalState();
    const next=Object.assign({},state);
    delete next.qris;
    next.cart=localCart();
    localStorage.setItem(APP_KEY,JSON.stringify(next));
    if(state.qris)localStorage.setItem(QRIS_KEY,state.qris);
    else localStorage.removeItem(QRIS_KEY);
    setBase(state,revision,stateHash);
    localStorage.removeItem(INIT_KEY);
    location.reload();
  }
  function showLogin(message){
    $('cloudLoginMessage').textContent=message||'Masuk dengan kata sandi bersama untuk menyinkronkan data.';
    panel('Login');
    $('cloudPassword').focus();
  }
  function localBackup(){
    const state=safeLocalState();
    if(!state){alert('Tidak ada data lokal yang dapat dicadangkan.');return;}
    delete state.pin;
    const blob=new Blob([JSON.stringify(state,null,2)],{type:'application/json'});
    const link=document.createElement('a');
    link.href=URL.createObjectURL(blob);
    link.download='cadangan-kasir-lokal-'+new Date().toISOString().slice(0,10)+'.json';
    link.click();
    setTimeout(()=>URL.revokeObjectURL(link.href),1000);
  }
  function showConflict(localState,remoteState,revision,reason){
    conflict={local:localState,remote:remoteState,revision};
    $('cloudConflictMessage').textContent=reason||'Data cloud dan data di perangkat ini sama-sama berubah sejak sinkron terakhir. Pilih data yang akan dipakai agar tidak ada perubahan yang hilang.';
    $('cloudReplaceLocal').hidden=!remoteState;
    $('cloudLoadRemote').hidden=!remoteState;
    panel('Conflict');
    status('Perlu penyelesaian konflik','warn');
  }
  async function push(state,revision){
    const result=await request('/api/state',{
      method:'PUT',
      headers:{'Content-Type':'application/json'},
      body:JSON.stringify({revision,state}),
    });
    const stateHash=await hash(state);
    setBase(state,result.revision,stateHash);
    localStorage.removeItem(INIT_KEY);
    pending=null;
    mode='cloud';gate.hidden=true;
    status(navigator.onLine===false?'Offline — menunggu koneksi':'Cloud tersinkron','ok');
    $('cloudModeBtn').textContent='Keluar dari cloud';
    $('cloudModeBtn').hidden=false;
  }
  async function reconcile(remote){
    if(!remote.state){
      if(localStorage.getItem(INIT_KEY)==='1'){
        const state=pending||safeLocalState();
        if(!state)throw new Error('Data awal aplikasi belum siap.');
        try{await push(state,0);}
        catch(error){
          if(error.status===409)return reconcile(error.body);
          throw error;
        }
        return;
      }
      $('cloudDownloadBeforeEmpty').hidden=!safeLocalState();
      $('cloudEmptyMessage').textContent='Penyimpanan cloud masih kosong. Untuk memulai sesuai pilihan Anda, data yang tersimpan di browser perangkat ini tidak akan diunggah. Simpan cadangan lokal terlebih dahulu bila masih diperlukan.';
      panel('Empty');
      return;
    }

    const local=safeLocalState();
    const localHash=local?await hash(local):'';
    const remoteHash=await hash(remote.state);
    const base=currentBase();
    if(!base.hash){
      if(local&&localHash!==remoteHash){
        showConflict(local,remote.state,remote.revision,'Cloud sudah memiliki data, sementara perangkat ini juga memiliki data lokal lama. Unduh cadangan jika perlu, lalu pilih apakah memakai data cloud atau tetap memakai perangkat ini secara lokal.');
        return;
      }
      applyCloudState(remote.state,remote.revision,remoteHash);
      return;
    }

    const localMatchesBase=!local||localHash===base.hash;
    const remoteMatchesBase=remoteHash===base.hash;
    if(localMatchesBase){
      if(!remoteMatchesBase||remote.revision!==base.revision){
        applyCloudState(remote.state,remote.revision,remoteHash);
        return;
      }
      mode='cloud';gate.hidden=true;
      status(navigator.onLine===false?'Offline — tersimpan lokal':'Cloud tersinkron','ok');
      $('cloudModeBtn').textContent='Keluar dari cloud';
      $('cloudModeBtn').hidden=false;
      return;
    }
    if(remoteMatchesBase&&remote.revision===base.revision){
      await push(local,base.revision);
      return;
    }
    if(localHash===remoteHash){
      setBase(remote.state,remote.revision,remoteHash);
      mode='cloud';gate.hidden=true;
      status('Cloud tersinkron','ok');
      return;
    }
    showConflict(local,remote.state,remote.revision);
  }
  async function start(){
    if(busy)return;
    busy=true;mode='connecting';panel('Busy');
    try{
      await request('/api/health');
      const remote=await request('/api/state');
      manualLocal=false;
      await reconcile(remote);
    }catch(error){
      if(error.status===401){
        showLogin('Masukkan kata sandi bersama untuk menyinkronkan data antarperangkat.');
      }else if(error.status===409&&error.body){
        await reconcile({revision:error.body.revision,state:error.body.state});
      }else{
        $('cloudOfflineMessage').textContent=error.status
          ?'Layanan cloud menolak permintaan ('+error.status+'). Pilih mode lokal atau coba hubungkan lagi.'
          :'Server cloud belum dapat dijangkau. Anda tetap bisa memakai data lokal di perangkat ini.';
        if(localStorage.getItem(BASE_HASH_KEY)){
          setLocalMode('Offline — perubahan tersimpan lokal');
        }else panel('Offline');
      }
    }finally{busy=false;}
  }
  async function refresh(){
    if(mode!=='cloud'||busy||conflict)return;
    busy=true;
    try{await reconcile(await request('/api/state'));}
    catch(error){
      if(error.status===401){mode='connecting';showLogin('Sesi cloud berakhir. Masuk kembali untuk melanjutkan sinkronisasi.');}
      else if(error.status===409&&error.body)await reconcile({revision:error.body.revision,state:error.body.state});
      else status('Offline — perubahan tersimpan lokal','local');
    }finally{busy=false;}
  }
  let changeTimer=null;
  function changed(){
    if(mode==='local'||mode==='connecting')return;
    const state=safeLocalState();
    if(!state)return;
    pending=state;
    clearTimeout(changeTimer);
    changeTimer=setTimeout(async()=>{
      if(mode!=='cloud'||busy||conflict)return;
      busy=true;
      try{
        const remote=await request('/api/state');
        const base=currentBase(),localHash=await hash(state),remoteHash=remote.state?await hash(remote.state):'';
        if(!remote.state&&localStorage.getItem(INIT_KEY)==='1'){
          await push(state,0);return;
        }
        if(remote.revision!==base.revision||remoteHash!==base.hash){
          if(localHash===base.hash){
            await reconcile(remote);
            return;
          }
          if(localHash===remoteHash){
            setBase(remote.state,remote.revision,remoteHash);pending=null;return;
          }
          showConflict(state,remote.state,remote.revision);
          return;
        }
        await push(state,base.revision);
      }catch(error){
        if(error.status===409&&error.body)await reconcile({revision:error.body.revision,state:error.body.state});
        else status('Offline — perubahan tersimpan lokal','local');
      }finally{busy=false;}
    },700);
  }
  function chooseLocal(){
    conflict=null;
    $('cloudPassword').value='';
    setLocalMode('Mode lokal — belum tersinkron');
  }

  $('cloudLoginForm').addEventListener('submit',async event=>{
    event.preventDefault();
    const button=$('cloudLoginButton');
    button.disabled=true;
    $('cloudLoginMessage').textContent='Memeriksa kata sandi…';
    try{
      await request('/api/login',{
        method:'POST',
        headers:{'Content-Type':'application/json'},
        body:JSON.stringify({password:$('cloudPassword').value}),
      });
      $('cloudPassword').value='';
      await start();
    }catch(error){
      showLogin(error.status===401?'Kata sandi salah. Periksa lalu coba lagi.':'Tidak dapat masuk: '+error.message);
    }finally{button.disabled=false;}
  });
  $('cloudStartEmpty').addEventListener('click',()=>{
    if(!confirm('Lanjutkan dengan penyimpanan cloud kosong? Data lokal aktif di browser perangkat ini akan diganti dan tidak dikirim ke cloud. Simpan cadangan terlebih dahulu bila masih diperlukan.'))return;
    localStorage.removeItem(APP_KEY);
    localStorage.removeItem(QRIS_KEY);
    localStorage.removeItem(BASE_HASH_KEY);
    localStorage.removeItem(REVISION_KEY);
    localStorage.setItem(INIT_KEY,'1');
    location.reload();
  });
  $('cloudDownloadLocal').addEventListener('click',localBackup);
  $('cloudDownloadBeforeEmpty').addEventListener('click',localBackup);
  $('cloudLoadRemote').addEventListener('click',()=>{
    if(!conflict||!conflict.remote)return;
    if(!confirm('Muat data cloud? Data aktif di perangkat ini akan diganti. Unduh cadangan lokal terlebih dahulu jika diperlukan.'))return;
    hash(conflict.remote).then(h=>applyCloudState(conflict.remote,conflict.revision,h)).catch(error=>alert(error.message));
  });
  $('cloudReplaceLocal').addEventListener('click',async()=>{
    if(!conflict)return;
    if(!confirm('PERHATIAN: seluruh data cloud akan diganti dengan data perangkat ini. Perubahan dari perangkat lain bisa hilang. Lanjutkan hanya jika memang ingin memakai data lokal sebagai versi utama.'))return;
    const local=safeLocalState();
    if(!local){alert('Data lokal tidak tersedia.');return;}
    $('cloudReplaceLocal').disabled=true;
    try{await push(local,conflict.revision);conflict=null;}
    catch(error){
      if(error.status===409&&error.body)showConflict(local,error.body.state,error.body.revision,'Cloud berubah lagi. Tinjau versi terbaru sebelum memilih.');
      else alert('Data belum disimpan ke cloud: '+error.message);
    }finally{$('cloudReplaceLocal').disabled=false;}
  });
  ['cloudUseLocalLogin','cloudUseLocalEmpty','cloudUseLocalConflict','cloudUseLocalOffline'].forEach(id=>{
    $(id).addEventListener('click',chooseLocal);
  });
  $('cloudRetry').addEventListener('click',()=>{manualLocal=false;start();});
  $('cloudModeBtn').addEventListener('click',async()=>{
    if(mode==='cloud'){
      try{await request('/api/logout',{method:'POST'});}catch(e){}
      mode='connecting';showLogin('Anda keluar dari sesi cloud. Masuk lagi untuk menyinkronkan perangkat.');
      $('cloudModeBtn').hidden=true;
    }else start();
  });

  window.kasirCloudSync={
    changed,
    start,
    hasEmptyStart:()=>localStorage.getItem(INIT_KEY)==='1',
  };
  window.addEventListener('online',()=>{
    if(mode==='cloud')refresh();
    else if(!manualLocal&&localStorage.getItem(BASE_HASH_KEY))start();
  });
  document.addEventListener('visibilitychange',()=>{if(!document.hidden)refresh();});
  setInterval(refresh,15000);
})();
