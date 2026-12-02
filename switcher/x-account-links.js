/* Hiroshima Cast Search: registered X accounts are merged into the matching industry's cast list. */
(()=>{
 const scriptIndustry=document.currentScript?.dataset?.industry||"";
 const host=location.hostname.toLowerCase();
 const pageIndustry=["デリヘル","メンズエステ","ソープランド"].includes(scriptIndustry)?scriptIndustry:
  host==="hiroshima-cast-ranking.onrender.com"?"デリヘル":
  host==="hiroshima-mens-esthe.onrender.com"?"メンズエステ":
  host==="hiroshima-soapland.onrender.com"?"ソープランド":null;
 const API="https://hiroshima-cast-refresh-api.onrender.com/api/storage/data/x_account_links";
 const norm=s=>String(s||"").normalize("NFKC").replace(/[\s　]/g,"").toLowerCase();
 const validRecord=r=>r&&["メンズエステ","デリヘル","ソープランド"].includes(r.industry)&&String(r.store||"").trim()&&String(r.cast||"").trim()&&/^https:\/\/(www\.)?x\.com\//i.test(String(r.url||""));
 const list=document.querySelector("#list");
 const meta=document.querySelector("#meta");
 if(!list||!pageIndustry)return;
 let records=[];
 let loadError="";
 const status=document.createElement("div");
 status.id="registered-cast-status";
 status.style.cssText="margin:8px 2px 12px;padding:9px 11px;border:1px solid #52715e;border-radius:9px;background:#14251f;color:#d9eee1;font-size:12px;line-height:1.6";
 const panel=document.createElement("section");
 panel.id="x-account-panel";
 panel.style.cssText="margin:0 0 14px;padding:12px;background:#14251f;border:1px solid #52715e;border-radius:12px;color:#f4f7f5";
 const panelTitle=document.createElement("strong");
 panelTitle.textContent="Xアカウント｜"+pageIndustry;
 panelTitle.style.cssText="display:block;margin-bottom:10px;font-size:14px";
 const panelBody=document.createElement("div");
 panel.append(panelTitle,panelBody);
 list.parentNode.insertBefore(panel,list);
 list.parentNode.insertBefore(status,list);
 const storeFilter=document.querySelector("#storeFilter");
 const q=document.querySelector("#q");
 function existingCard(record){
  return [...list.querySelectorAll("article.item:not([data-registered-cast])")].find(card=>{
   const name=card.querySelector(".name")?.textContent||"";
   const sub=card.querySelector(".sub")?.textContent||"";
   return norm(name)===norm(record.cast)&&norm(sub).includes(norm(record.store));
  });
 }
 function makeRegisteredCard(record){
  const card=document.createElement("article");
  card.className="item";card.dataset.registeredCast="1";
  const rank=document.createElement("div");rank.className="rank";rank.textContent="順位未確定";
  const info=document.createElement("div");
  const name=document.createElement("div");name.className="name";name.textContent=record.cast;
  const store=document.createElement("div");store.className="sub";store.textContent="店舗："+record.store+"｜登録キャスト";
  const details=document.createElement("div");details.className="details";
  details.textContent="Xアカウント登録済み。年齢・プロフィール・口コミ等の照合前のため、人気順位・口コミ順位には未算入です。";
  const link=document.createElement("a");link.href=record.url;link.target="_blank";link.rel="noopener noreferrer";link.className="profile-link";link.textContent="Xアカウントを開く";
  info.append(name,store,details,link);card.append(rank,info);
  return card;
 }
 function sync(){
  list.querySelectorAll("article.item[data-registered-cast]").forEach(card=>card.remove());
  panelBody.replaceChildren();
  let added=0,linked=0;
  const query=norm(q?.value||"");
  const filter=storeFilter?.value||"all";
  const filtered=records.filter(r=>r.industry===pageIndustry&&(!query||norm(r.cast+" "+r.store).includes(query)));
  const panelRecords=records.filter(r=>r.industry===pageIndustry);
  if(!panelRecords.length){
   const empty=document.createElement("div");empty.textContent="この業種の登録アカウントは現在0件です。";empty.style.cssText="padding:8px 0;color:#bdcec4;font-size:12px";panelBody.append(empty);
  }else{
   panelRecords.forEach(record=>{
    const row=document.createElement("div");row.style.cssText="font-size:12px;line-height:1.6;padding:8px 0;border-top:1px solid #385447";
    const label=document.createElement("div");label.textContent=record.store+"｜"+record.cast+(record.accountName?"（"+record.accountName+"）":"");row.append(label);
    const a=document.createElement("a");a.href=record.url;a.target="_blank";a.rel="noopener noreferrer";a.textContent="Xアカウントを開く";a.style.cssText="color:#a5e2bd;font-weight:700";row.append(a);
    if(record.instagram){const ig=document.createElement("div");ig.textContent="Instagram："+record.instagram;ig.style.color="#bdcec4";row.append(ig);}
    panelBody.append(row);
   });
  }
  for(const record of filtered){
   const matched=existingCard(record);
   if(matched){
    if(!matched.querySelector("[data-x-account-link]")){
     const a=document.createElement("a");a.dataset.xAccountLink="1";a.href=record.url;a.target="_blank";a.rel="noopener noreferrer";a.className="profile-link";a.textContent="Xアカウントを開く";
     matched.querySelector(".name")?.parentNode?.append(a);
    }
    linked++;
    continue;
   }
   if(filter!=="all"){
    const store=norm(record.store);
    const fits=(filter==="coco"&&store.includes("coco"))||(filter==="rush"&&store.includes("rush"));
    if(!fits)continue;
   }
   list.append(makeRegisteredCard(record));added++;
  }
  status.textContent=loadError?
   "登録キャストの取得に失敗しました。ランキングへの反映は未確認です（"+loadError+"）。":
   "登録データ反映："+added+"名を一覧に追加／既存キャストへのX紐付け "+linked+"件。追加キャストは順位未確定として表示しています。";
  if(meta&&!loadError){const base=meta.textContent.replace(/｜登録キャスト .*$/,"");meta.textContent=base+"｜登録キャスト "+(added+linked)+"件反映（順位未確定を含む）";}
 }
 async function load(){
  try{
   const response=await fetch(API,{method:"GET",cache:"no-store"});
   const payload=await response.json();
   if(!response.ok)throw new Error(payload.error||("HTTP "+response.status));
   let remote=Array.isArray(payload)?payload:null;
   if(!remote)for(const key of ["data","value","records","items","result"]){if(Array.isArray(payload?.[key])){remote=payload[key];break;}}
   if(!remote)throw new Error("保存データ形式が不正です");
   records=remote.filter(validRecord);
   loadError="";
  }catch(error){loadError=String(error?.message||error);records=[];}
  sync();
 }
 const observer=new MutationObserver(mutations=>{
  const changedBase=mutations.some(m=>[...m.addedNodes,...m.removedNodes].some(n=>n.nodeType===1&&!n.matches?.("[data-registered-cast]")&&!n.closest?.("[data-registered-cast]")));
  if(changedBase)sync();
 });
 observer.observe(list,{childList:true});
 q?.addEventListener("input",sync);
 storeFilter?.addEventListener("change",sync);
 load();
})();
