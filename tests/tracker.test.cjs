const {test,before,after} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const {execFileSync} = require('node:child_process');
const {chromium} = require('playwright');

const root = path.resolve(__dirname,'..');
const prefix = 'bglr-spend-tracker-v1';
const hashFor = (name,pin)=>{
  let h=5381;
  for(const c of `${name.trim().toLowerCase()}|${pin}`) h=((h*33)^c.charCodeAt(0))>>>0;
  return h.toString(16);
};
const ownerHash = hashFor('Test Owner','2468');
const key = `${prefix}::${ownerHash}`;
const fixedTime = new Date('2026-11-23T06:30:00Z');
const entry = (id,date,amount,category='Food',note='Test expense')=>({id,date,amount,category,note,tags:[]});
const fixture = ()=>({entries:[entry(1,'2026-08-03',806),entry(2,'2026-10-15',200),
  entry(3,'2026-11-01',100),entry(4,'2026-11-02',2000,'Sports'),
  entry(5,'2026-11-23',140),entry(6,'2026-11-23',0.1),entry(7,'2026-11-23',0.2)],
  budgets:{'2026-08':{Food:500}},salary:60000,goals:[{id:98,name:'Test goal',saved:100,target:1000}],
  nextId:100,updatedAt:1});
let browser,server,url;
let legacyMode=false;
const legacyFile = name=>execFileSync('git',['show',`9add200:${name}`],{cwd:root}).toString();
const oldHtml=legacyFile('index.html'),oldWorker=legacyFile('service-worker.js');

before(async()=>{
  server=http.createServer((req,res)=>{
    const route=new URL(req.url,'http://localhost').pathname;
    const file=route==='/'?'index.html':route.slice(1);
    if(!['index.html','manifest.json','service-worker.js'].includes(file) && !/^icons\/[a-z0-9.-]+$/.test(file)){
      res.writeHead(404);res.end();return;
    }
    res.setHeader('Cache-Control','no-store');
    res.setHeader('Content-Type',file.endsWith('.js')?'application/javascript':file.endsWith('.json')?'application/json':file.endsWith('.png')?'image/png':'text/html');
    res.end(legacyMode && file==='index.html'?oldHtml:legacyMode && file==='service-worker.js'?oldWorker:fs.readFileSync(path.join(root,file)));
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  url=`http://127.0.0.1:${server.address().port}`;
  browser=await chromium.launch();
});
after(async()=>{await browser?.close();await new Promise(resolve=>server?.close(resolve));});

async function setup(data=fixture(),options={}){
  const context=await browser.newContext({timezoneId:'Asia/Kolkata',serviceWorkers:options.worker?'allow':'block',
    viewport:options.viewport||{width:390,height:844},colorScheme:options.scheme||'light'});
  await context.route(/fonts\.(googleapis|gstatic)\.com/,route=>route.abort());
  const page=await context.newPage();
  const errors=[];page.on('pageerror',e=>errors.push(e.message));
  await page.clock.install({time:fixedTime});
  await page.goto(url);
  if(data!==null){
    await page.evaluate(({prefix,key,hash,data})=>{
      localStorage.setItem(prefix+'::profiles',JSON.stringify({[hash]:{name:'Test Owner'}}));
      localStorage.setItem('activeProfileHash',hash);
      localStorage.setItem(key,typeof data==='string'?data:JSON.stringify(data));
    },{prefix,key,hash:ownerHash,data});
    await page.reload();
  }
  return {context,page,errors};
}
async function getData(page){return page.evaluate(k=>JSON.parse(localStorage.getItem(k)),key);}
async function add(page,{date='2026-11-23',amount='150',note='Lunch',category='Food'}={}){
  await page.click('[data-tab="add"]');
  await page.fill('#fDate',date);await page.fill('#fAmount',amount);
  if(await page.locator('#categoryChips').count()) await page.locator(`[data-entry-category="${category}"]`).click();
  else await page.selectOption('#fCategory',category);
  await page.fill('#fNote',note);
  await page.click('#submitBtn');
}
async function importData(page,data){
  await page.click('[data-tab="entries"]');
  const dialogs=[];const handler=async dialog=>{dialogs.push(dialog.message());await dialog.accept();};
  page.on('dialog',handler);
  await page.setInputFiles('#importFile',{name:'test-backup.json',mimeType:'application/json',buffer:Buffer.from(JSON.stringify(data))});
  await page.waitForFunction(()=>document.getElementById('importFile').value==='');
  // FileReader dispatches after the input event has returned.
  await page.waitForFunction(()=>document.getElementById('overviewCards').children.length>0);
  await page.evaluate(()=>new Promise(resolve=>setTimeout(resolve,100)));
  page.off('dialog',handler);
  return dialogs;
}
async function openMonth(page,key){
  await page.click('[data-tab="overall"]');
  await page.locator(`[data-chart-month="${key}"]`).dispatchEvent('click');
  await page.click('#openOverallMonth');
}

const paytmTx=(reference,overrides={})=>({reference,date:'2026-12-02',amount:99.25,direction:'debit',kind:'payment',description:'Example merchant',category:'Food',originalTag:'Food',...overrides});
const paytmPack=transactions=>({format:'paytm-transaction-pack',version:1,transactions});
async function choosePaytm(page,transactions){
  await page.click('[data-tab="entries"]');
  await page.setInputFiles('#paytmImportFile',{name:'prepared-paytm.json',mimeType:'application/json',buffer:Buffer.from(JSON.stringify(paytmPack(transactions)))});
}

test('Paytm import appends reviewed expenses, flags manual matches, excludes credits and skips repeat references',async()=>{
  const data=fixture();
  data.entries.push({...entry(88,'2026-12-03',20),source:'paytm',sourceRef:'111111111111'});
  const {context,page,errors}=await setup(data);
  const txs=[paytmTx('222222222222',{category:'Subscriptions'}),
    paytmTx('111111111111',{date:'2026-12-03',amount:20}),
    paytmTx('333333333333',{date:'2026-11-01',amount:100}),
    paytmTx('444444444444',{amount:75,kind:'transfer'}),
    paytmTx('555555555555',{amount:40,kind:'received',direction:'credit'}),
    paytmTx('666666666666',{amount:10,kind:'refund',direction:'credit'}),
    paytmTx('777777777777',{amount:1,reviewReason:'Possible test payment'})];
  try{
    await choosePaytm(page,txs);
    await page.waitForSelector('#paytmReviewDialog[open]');
    assert.equal(await page.locator('[data-paytm-check]:checked').count(),1);
    assert.equal(await page.locator('[data-paytm-check="1"]').isDisabled(),true);
    assert.equal(await page.locator('[data-paytm-check="2"]').isChecked(),false);
    assert.match(await page.locator('#paytmReviewSummary').innerText(),/2 received\/refund\/self-transfer/);
    await page.check('[data-paytm-check="3"]');
    await page.selectOption('[data-paytm-category="3"]','Gift');
    await page.click('#paytmConfirmImport');
    await page.waitForSelector('#paytmReviewDialog[open]',{state:'hidden'});
    const saved=await getData(page);
    assert.equal(saved.entries.length,data.entries.length+2);
    assert.deepEqual(saved.entries.slice(0,data.entries.length),data.entries);
    assert.equal(saved.salary,data.salary);
    assert.deepEqual(saved.budgets,data.budgets);
    assert.equal(saved.entries.at(-2).amount,99.25);
    assert.equal(saved.entries.at(-2).category,'Subscriptions');
    assert.equal(saved.entries.at(-1).category,'Gift');
    assert.equal(saved.entries.at(-1).sourceRef,'444444444444');
    assert.match(await page.locator('#paytmImportStatus').innerText(),/Added 2 Paytm expenses/);
    await page.reload();
    assert.equal((await getData(page)).entries.length,saved.entries.length);
    await choosePaytm(page,txs);
    await page.waitForSelector('#paytmReviewDialog[open]');
    assert.equal(await page.locator('[data-paytm-check]:checked').count(),0);
    assert.equal(await page.locator('[data-paytm-check]:disabled').count(),3);
    assert.equal(await page.locator('#paytmConfirmImport').isDisabled(),true);
    await page.click('#paytmCancelImport');
    assert.deepEqual(await getData(page),saved);
    assert.deepEqual(errors,[]);
  }finally{await context.close();}
});

test('Paytm import rejects malformed packs atomically and cancellation keeps the original profile',async()=>{
  const {context,page,errors}=await setup();
  try{
    const before=await getData(page);
    for(const txs of [[paytmTx('123456789012',{direction:'credit'})],
      [paytmTx('123456789012',{amount:-1})],
      [paytmTx('123456789012',{date:'2026-11-31'})],
      [paytmTx('123456789012'),paytmTx('123456789012')]]){
      await choosePaytm(page,txs);
      await page.waitForFunction(()=>document.getElementById('paytmImportStatus').textContent.includes('Could not import'));
      assert.equal(await page.locator('#paytmReviewDialog').getAttribute('open'),null);
      assert.deepEqual(await getData(page),before);
    }
    await choosePaytm(page,[paytmTx('123456789012')]);
    await page.waitForSelector('#paytmReviewDialog[open]');
    await page.click('#paytmClearSelection');
    assert.equal(await page.locator('#paytmConfirmImport').isDisabled(),true);
    await page.click('#paytmSelectMerchants');
    assert.equal(await page.locator('[data-paytm-check]:checked').count(),1);
    await page.click('#paytmCancelImport');
    assert.deepEqual(await getData(page),before);
    assert.deepEqual(errors,[]);
  }finally{await context.close();}
});

test('Paytm review handles mobile, escaped labels, stale storage and profile switches without leaking entries',async()=>{
  const {context,page,errors}=await setup(fixture(),{viewport:{width:320,height:740}});
  try{
    const before=await getData(page);
    await choosePaytm(page,[paytmTx('123456789012',{description:'<img src=x onerror="window.injected=1">',category:'<script>alert(1)</script>'})]);
    await page.waitForSelector('#paytmReviewDialog[open]');
    assert.equal(await page.evaluate(()=>window.injected),undefined);
    assert.equal(await page.locator('#paytmReviewList img,#paytmReviewList script').count(),0);
    assert.equal(await page.$eval('#paytmReviewDialog',el=>el.scrollWidth<=el.clientWidth),true);
    await page.screenshot({path:path.join(root,'test-results','paytm-review-mobile.png')});
    await page.evaluate(k=>{
      const saved=JSON.parse(localStorage.getItem(k));saved.updatedAt=987654;localStorage.setItem(k,JSON.stringify(saved));
    },key);
    await page.click('#paytmConfirmImport');
    assert.equal(await page.locator('#paytmReviewDialog').getAttribute('open'),'');
    assert.equal((await getData(page)).entries.length,before.entries.length);
    assert.match(await page.locator('#paytmReviewError').innerText(),/Could not save/);
    await page.evaluate(()=>enterDemoMode());
    assert.equal(await page.locator('#paytmReviewDialog').getAttribute('open'),null);
    assert.equal(await page.locator('#paytmReviewList').innerText(),'');
    assert.equal(await page.locator('#paytmImportStatus').innerText(),'');
    assert.deepEqual(errors,[]);
  }finally{await context.close();}
});

test('legacy reproduction: split paise fail native validation and missing backup fields crash boot',async()=>{
  legacyMode=true;
  const {context,page}=await setup();
  try{
    await page.click('[data-tab="add"]');
    await page.check('#fSplitToggle');await page.fill('#fSplitTotal','1000');await page.fill('#fSplitCount','3');
    assert.equal(await page.$eval('#fAmount',el=>el.validity.stepMismatch),true);
    await page.evaluate(({key})=>localStorage.setItem(key,JSON.stringify({entries:[]})),{key});
    const error=page.waitForEvent('pageerror');
    await page.reload();
    assert.match((await error).message,/undefined/);
  }finally{legacyMode=false;await context.close();}
});

test('sample exploration, profile creation and entry gating work without Budget or Plan',async()=>{
  const {context,page,errors}=await setup(null);
  try{
    assert.deepEqual(await page.locator('.tab-btn').allTextContents(),['Monthly','Money Story','Quick Add','Entries']);
    assert.equal(await page.locator('#tab-budget,#tab-plan').count(),0);
    await add(page);
    assert.equal(await page.locator('#authCreate').isVisible(),true);
    assert.equal(await page.evaluate(()=>localStorage.length),0);
    await page.fill('#createName','New Visitor');await page.fill('#createPin','2468');await page.fill('#createPinConfirm','2468');
    await page.click('#createForm button[type="submit"]');
    assert.equal(await page.locator('#authConfirm').isVisible(),true,JSON.stringify({errors,form:await page.$eval('#createForm',f=>({valid:f.checkValidity(),fields:[...f.querySelectorAll('input')].map(x=>({id:x.id,value:x.value,valid:x.checkValidity()}))})),message:await page.locator('#createError').textContent()}));
    await page.fill('#confirmPinInput','2468');await page.click('#confirmForm button');
    await page.click('#greetOverlay');
    assert.match(await page.locator('#overviewCards').innerText(),/₹0/);
    await add(page);
    assert.match(await page.locator('#lastAdded').innerText(),/Added: ₹150/);
    assert.deepEqual(errors,[]);
  }finally{await context.close();}
});

test('monthly list is removed while Money Story retains accurate selectable monthly graph totals',async()=>{
  const {context,page,errors}=await setup();
  try{
    assert.equal(await page.locator('#monthlyTotalsPanel').count(),0);
    await page.click('[data-tab="overall"]');
    assert.match(await page.locator('[data-chart-month="2026-11"]').getAttribute('aria-label'),/₹2,240.3/);
    assert.match(await page.locator('[data-chart-month="2026-10"]').getAttribute('aria-label'),/₹200/);
    assert.match(await page.locator('[data-chart-month="2026-09"]').getAttribute('aria-label'),/₹0/);
    assert.match(await page.locator('[data-chart-month="2026-08"]').getAttribute('aria-label'),/₹806/);
    assert.equal(await page.locator('#overallSummary .value').innerText(),'₹3,246.3');
    await openMonth(page,'2026-08');
    assert.equal(await page.locator('#overviewMonthLabel').innerText(),'August 2026');
    assert.match(await page.locator('#overviewCards').innerText(),/₹806/);
    await openMonth(page,'2026-09');
    assert.match(await page.locator('#overviewCards').innerText(),/₹0/);
    assert.deepEqual(errors,[]);
  }finally{await context.close();}
});

test('November additions select the right month, edit/delete update totals and reload retains history',async()=>{
  const {context,page,errors}=await setup();
  try{
    await openMonth(page,'2026-08');
    await add(page,{date:'2026-11-24',amount:'149.25'});
    await page.click('[data-tab="overview"]');
    assert.equal(await page.locator('#overviewMonthLabel').innerText(),'November 2026');
    assert.match(await page.locator('.card.wide').innerText(),/₹2,389.55/);
    await page.reload();
    assert.equal((await getData(page)).entries.length,8);
    await page.click('[data-tab="entries"]');
    await page.locator('.entry-row').first().getByLabel('Edit entry').click();
    await page.fill('#fAmount','160.50');await page.click('#submitBtn');
    assert.match(await page.locator('#lastAdded').innerText(),/Updated: ₹160.5/);
    await page.click('[data-tab="entries"]');
    page.once('dialog',dialog=>dialog.accept());
    await page.locator('.entry-row').first().getByLabel('Delete entry').click();
    assert.equal((await getData(page)).entries.length,7);
    assert.deepEqual((await getData(page)).goals,fixture().goals);
    assert.deepEqual(errors,[]);
  }finally{await context.close();}
});

test('Monday and cross-month weeks include all local calendar dates; year rollover works',async()=>{
  const {context,page}=await setup();
  try{
    const week=page.locator('.card').filter({hasText:'This week so far'});
    assert.match(await week.innerText(),/₹140.3/);
    assert.match(await page.locator('#weeklyTable').innerText(),/23 Nov – 29 Nov/);
    await page.clock.setFixedTime(new Date('2026-11-01T06:30:00Z'));
    await page.reload();
    // 1 November is a Sunday, so this week's prior-month expenses must be included.
    const old=await getData(page);old.entries.push(entry(101,'2026-10-31',50));
    await page.evaluate(({key,old})=>localStorage.setItem(key,JSON.stringify(old)),{key,old});await page.reload();
    assert.match(await page.locator('.card').filter({hasText:'This week so far'}).innerText(),/₹150/);
    const dateChecks=await page.evaluate(()=>({dec:shiftMonth('2026-11',1),jan:shiftMonth('2026-12',1),past:shiftMonth('2026-01',-1),leap:isValidDate('2028-02-29'),invalid:isValidDate('2026-11-31')}));
    assert.deepEqual(dateChecks,{dec:'2026-12',jan:'2027-01',past:'2025-12',leap:true,invalid:false});
  }finally{await context.close();}
});

test('split bills accept decimal shares and a following unsplit entry still saves',async()=>{
  const {context,page,errors}=await setup();
  try{
    await page.click('[data-tab="add"]');await page.fill('#fDate','2026-11-23');
    await page.locator('#entryDetails summary').click();
    await page.check('#fSplitToggle');await page.fill('#fSplitTotal','1000');await page.fill('#fSplitCount','3');
    assert.equal(await page.inputValue('#fAmount'),'333.33');
    assert.equal(await page.$eval('#entryForm',el=>el.checkValidity()),true);
    await page.click('#submitBtn');
    assert.equal((await getData(page)).entries.at(-1).amount,333.33);
    await add(page,{amount:'20.25'});
    assert.equal((await getData(page)).entries.length,9);
    assert.equal((await getData(page)).entries.at(-1).amount,20.25);
    assert.deepEqual(errors,[]);
  }finally{await context.close();}
});

test('custom labels and notes render as text and cannot corrupt the layout or execute markup',async()=>{
  const data=fixture();
  const label='Other " & <img src=x onerror="window.bad=1">';
  data.entries.push(entry(20,'2026-11-23',25,label,'<img src=x onerror="window.bad=2">'));
  data.entries.push(entry(21,'2026-11-23',30,'__proto__','constructor'));
  const {context,page,errors}=await setup(data);
  try{
    assert.equal(await page.locator('#categoryBars img').count(),0);
    assert.equal(await page.evaluate(()=>window.bad),undefined);
    await page.locator('#categoryBars .cat-row').filter({hasText:'Other "'}).click();
    assert.match(await page.locator('.cat-detail').innerText(),/<img/);
    await page.click('[data-tab="entries"]');
    assert.equal(await page.locator('#entriesTable img').count(),0);
    await page.selectOption('#filterCategory',label);
    assert.equal(await page.locator('.entry-row').count(),1);
    assert.deepEqual(errors,[]);
  }finally{await context.close();}
});

test('minimal old backups normalize amounts/IDs, preserve metadata, and malformed imports cannot replace data',async()=>{
  const {context,page,errors}=await setup();
  try{
    const dialogs=await importData(page,{entries:[entry('1','2026-11-20','125.50','Training'),entry('1','2026-11-21','50')],goals:[{id:9,name:'Test'}]});
    assert.ok(dialogs.includes('Import complete.'));
    const saved=await getData(page);
    assert.equal(saved.entries[0].amount,125.5);
    assert.equal(saved.entries[0].category,'Sports');
    assert.equal(new Set(saved.entries.map(e=>e.id)).size,2);
    assert.ok(saved.nextId>Math.max(...saved.entries.map(e=>e.id)));
    const before=JSON.stringify(saved);
    const invalid=await importData(page,{entries:[entry(1,'2026-11-31',300)]});
    assert.ok(invalid.some(x=>x.includes('invalid date')));
    assert.equal(JSON.stringify(await getData(page)),before);
    assert.deepEqual(errors,[]);
  }finally{await context.close();}
});

test('unreadable saved data is never overwritten and can be exported for recovery',async()=>{
  const raw='{broken November data';
  const {context,page,errors}=await setup(raw);
  try{
    assert.match(await page.locator('#dataStatus').innerText(),/could not be read/);
    await add(page);
    assert.equal(await page.evaluate(k=>localStorage.getItem(k),key),raw);
    assert.equal(await page.inputValue('#fAmount'),'150');
    await page.click('[data-tab="entries"]');
    const downloadEvent=page.waitForEvent('download');await page.click('#exportBtn');
    const download=await downloadEvent;
    assert.equal(fs.readFileSync(await download.path(),'utf8'),raw);
    assert.deepEqual(errors,[]);
  }finally{await context.close();}
});

test('failed writes retain the form and show an error without a false success',async()=>{
  const {context,page}=await setup();
  try{
    const before=await getData(page);
    await page.evaluate(k=>{
      const original=Storage.prototype.setItem;
      Storage.prototype.setItem=function(name,value){if(name===k) throw new DOMException('Full','QuotaExceededError');return original.call(this,name,value);};
    },key);
    await add(page,{amount:'222'});
    assert.match(await page.locator('#dataStatus').innerText(),/could not be saved/);
    assert.equal(await page.inputValue('#fAmount'),'222');
    assert.equal(await page.locator('#lastAdded').innerText(),'');
    assert.deepEqual(await getData(page),before);
    assert.equal(await page.evaluate(()=>state.entries.length),before.entries.length);
  }finally{await context.close();}
});

test('stale tabs cannot overwrite a newer saved entry',async()=>{
  const {context,page}=await setup();
  try{
    const other=await context.newPage();await other.clock.install({time:fixedTime});await other.goto(url);
    await add(other,{amount:'777'});
    await add(page,{amount:'888'});
    assert.match(await page.locator('#dataStatus').innerText(),/another window/);
    assert.equal(await page.inputValue('#fAmount'),'888');
    const data=await getData(page);
    assert.equal(data.entries.at(-1).amount,777);
    assert.equal(data.entries.length,8);
  }finally{await context.close();}
});

test('logging out clears edit IDs, search and filters before another profile signs in',async()=>{
  const {context,page,errors}=await setup();
  try{
    await page.click('[data-tab="entries"]');await page.fill('#searchNotes','Test expense');
    await page.locator('.entry-row').first().getByLabel('Edit entry').click();
    await page.click('#lockBtn');
    assert.equal(await page.inputValue('#editId'),'');
    assert.equal(await page.inputValue('#searchNotes'),'');
    assert.equal(await page.locator('#tab-overview').isVisible(),true);
    await page.click('#demoSignInBtn');
    await page.fill('#signInName','Test Owner');await page.fill('#pinInput','9999');await page.click('#signInForm button');
    assert.equal(await page.locator('#signInError').isVisible(),true);
    await page.fill('#pinInput','2468');await page.click('#signInForm button');await page.click('#greetOverlay');
    assert.deepEqual(await getData(page),fixture());
    assert.deepEqual(errors,[]);
  }finally{await context.close();}
});

test('historical recurring configuration does not add hidden expenses after removing Budget and Plan',async()=>{
  const data=fixture();data.recurring=[{id:80,label:'Old subscription',amount:999,dayOfMonth:1,category:'Fun'}];
  const {context,page}=await setup(data);
  try{
    await page.reload();
    assert.deepEqual(await getData(page),data);
    await add(page);
    assert.deepEqual((await getData(page)).recurring,data.recurring);
    assert.deepEqual((await getData(page)).budgets,data.budgets);
    assert.deepEqual((await getData(page)).goals,data.goals);
  }finally{await context.close();}
});

test('mobile and laptop layouts have no horizontal overflow in light or dark mode',async()=>{
  const {context,page,errors}=await setup();
  try{
    for(const width of [320,375,390,768,1440]){
      await page.setViewportSize({width,height:844});
      for(const tab of ['overview','overall','add','entries']){
        await page.click(`[data-tab="${tab}"]`);
        const dimensions=await page.evaluate(()=>({scroll:document.documentElement.scrollWidth,width:innerWidth}));
        assert.ok(dimensions.scroll<=dimensions.width,`${width}px ${tab}: ${JSON.stringify(dimensions)}`);
      }
    }
    await page.emulateMedia({colorScheme:'dark'});await page.setViewportSize({width:390,height:844});await page.click('[data-tab="overview"]');
    await page.evaluate(()=>scrollTo(0,0));
    fs.mkdirSync(path.join(root,'test-results'),{recursive:true});
    await page.screenshot({path:path.join(root,'test-results','overview-mobile.png'),fullPage:true,animations:'disabled'});
    await page.setViewportSize({width:1440,height:1000});
    await page.screenshot({path:path.join(root,'test-results','overview-desktop.png'),fullPage:true,animations:'disabled'});
    await page.click('[data-tab="overall"]');await page.setViewportSize({width:390,height:844});
    await page.waitForFunction(()=>{
      const svg=document.querySelector('#overallChart svg');
      return svg.getBoundingClientRect().width/svg.viewBox.baseVal.width>.95;
    });
    await page.evaluate(()=>scrollTo(0,0));
    await page.screenshot({path:path.join(root,'test-results','overall-mobile.png'),fullPage:true,animations:'disabled'});
    await page.click('[data-tab="add"]');await page.evaluate(()=>scrollTo(0,0));
    await page.screenshot({path:path.join(root,'test-results','quick-add-mobile.png'),fullPage:true,animations:'disabled'});
    assert.deepEqual(errors,[]);
  }finally{await context.close();}
});

test('Quick Add supports amount-only saving, category/amount/date chips, retained context and Undo',async()=>{
  const {context,page,errors}=await setup();
  try{
    const before=await getData(page);
    await page.click('[data-tab="add"]');
    assert.equal(await page.locator('#entryDetails').getAttribute('open'),null);
    await page.evaluate(()=>scrollTo(0,0));
    assert.ok(await page.$eval('#submitBtn',button=>button.getBoundingClientRect().bottom<=innerHeight),'Save remains reachable on mobile');
    await page.click('[data-amount="150"]');
    await page.click('[data-entry-category="Transport"]');
    await page.click('#entryYesterday');
    assert.equal(await page.inputValue('#fDate'),'2026-11-22');
    assert.equal(await page.locator('#submitBtn').innerText(),'Save ₹150');
    await page.click('#submitBtn');
    let saved=await getData(page);
    assert.equal(saved.entries.at(-1).amount,150);
    assert.equal(saved.entries.at(-1).category,'Transport');
    assert.equal(saved.entries.at(-1).date,'2026-11-22');
    assert.equal(saved.entries.at(-1).note,'');
    assert.equal(await page.inputValue('#fDate'),'2026-11-22');
    assert.equal(await page.inputValue('#fCategory'),'Transport');
    assert.equal(await page.inputValue('#fAmount'),'');
    assert.equal(await page.locator('#undoLastAdd').isVisible(),true);
    await page.click('#undoLastAdd');
    assert.deepEqual((await getData(page)).entries,before.entries);
    await page.click('#entryToday');await page.fill('#fAmount','20.50');await page.press('#fAmount','Enter');
    assert.equal((await getData(page)).entries.at(-1).date,'2026-11-23');
    assert.equal((await getData(page)).entries.at(-1).amount,20.5);
    assert.deepEqual(errors,[]);
  }finally{await context.close();}
});

test('recent single expenses can be repeated once without a double-tap duplicate and undone',async()=>{
  const {context,page,errors}=await setup({entries:[entry(1,'2026-11-23',80,'Food','')],nextId:2});
  try{
    await page.click('[data-tab="add"]');
    assert.equal(await page.locator('#quickAdds .quick-add-btn').count(),1);
    await page.locator('#quickAdds .quick-add-btn').dblclick();
    assert.equal((await getData(page)).entries.length,2);
    await page.click('#undoLastAdd');
    assert.equal((await getData(page)).entries.length,1);
    await page.click('#lockBtn');
    assert.equal(await page.locator('#undoLastAdd').isVisible(),false);
    assert.deepEqual(errors,[]);
  }finally{await context.close();}
});

test('Other category is quick to reuse without adding it to permanent category choices',async()=>{
  const {context,page,errors}=await setup();
  try{
    await page.click('[data-tab="add"]');
    await page.click('[data-entry-category="__other__"]');
    await page.fill('#fCustomCategory','Pets');await page.fill('#fAmount','100');await page.click('#submitBtn');
    assert.equal(await page.inputValue('#fCustomCategory'),'Pets');
    assert.equal((await getData(page)).entries.at(-1).category,'Pets');
    assert.equal(await page.locator('#categoryChips').innerText().then(t=>t.includes('Pets')),false);
    await page.fill('#fAmount','50');await page.click('#submitBtn');
    assert.equal((await getData(page)).entries.at(-1).category,'Pets');
    assert.deepEqual(errors,[]);
  }finally{await context.close();}
});

async function chooseDates(page,start,end){
  await page.click('[data-tab="overall"]');
  if(!await page.$eval('#storyRangePanel',el=>el.open)) await page.locator('#storyRangePanel summary').click();
  await page.fill('#storyStart',start);await page.fill('#storyEnd',end);
  await page.locator('#storyRangeForm button[type="submit"]').click();
}
test('Money Story defaults to first and last entries and custom dates filter totals/categories/graphs inclusively',async()=>{
  const {context,page,errors}=await setup();
  try{
    const before=await getData(page);
    await page.click('[data-tab="overall"]');
    assert.match(await page.locator('#overallSummary').innerText(),/3 Aug 2026 – 23 Nov 2026/);
    await chooseDates(page,'2026-11-01','2026-11-02');
    assert.equal(await page.locator('#overallSummary .value').innerText(),'₹2,100');
    assert.match(await page.locator('#overallSummary').innerText(),/2[\s\S]*expenses recorded/);
    assert.match(await page.locator('#overallCategories').innerText(),/Food[\s\S]*₹100/);
    assert.equal(await page.locator('[data-chart-month]').count(),1);
    assert.match(await page.locator('[data-chart-month="2026-11"]').getAttribute('aria-label'),/₹2,100/);
    await page.click('[data-graph-mode="cumulative"]');
    assert.match(await page.locator('[data-chart-month="2026-11"]').getAttribute('aria-label'),/₹2,100 running total/);
    await page.setViewportSize({width:320,height:844});
    assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
    assert.match(await page.locator('#overallChartDetail').innerText(),/chosen dates/);
    assert.equal(await page.locator('#openOverallMonth').innerText(),'Open full month');
    assert.deepEqual(await getData(page),before);
    assert.deepEqual(errors,[]);
  }finally{await context.close();}
});

test('date ranges reject reversed dates, handle empty and one-sided dates and reset to dynamic defaults',async()=>{
  const {context,page,errors}=await setup();
  try{
    await chooseDates(page,'2026-11-23','2026-08-03');
    assert.equal(await page.locator('#storyRangeError').isVisible(),true);
    assert.equal(await page.locator('#overallSummary .value').innerText(),'₹3,246.3');
    await chooseDates(page,'2026-09-01','2026-09-30');
    assert.equal(await page.locator('#overallSummary .value').innerText(),'₹0');
    assert.match(await page.locator('#overallChart').innerText(),/No expenses in this range/);
    await chooseDates(page,'2026-11-02','');
    assert.equal(await page.locator('#overallSummary .value').innerText(),'₹2,140.3');
    await chooseDates(page,'','2026-10-31');
    assert.equal(await page.locator('#overallSummary .value').innerText(),'₹1,006');
    await page.locator('#storyRangePanel summary').click();await page.click('#resetStoryRange');
    assert.equal(await page.locator('#overallSummary .value').innerText(),'₹3,246.3');
    await add(page,{date:'2026-12-01',amount:'100'});await page.click('[data-tab="overall"]');
    assert.match(await page.locator('#overallSummary').innerText(),/3 Aug 2026 – 1 Dec 2026/);
    assert.equal(await page.locator('#overallSummary .value').innerText(),'₹3,346.3');
    assert.deepEqual(errors,[]);
  }finally{await context.close();}
});

test('custom ranges and draft form state are isolated between profiles',async()=>{
  const {context,page,errors}=await setup();
  try{
    await chooseDates(page,'2026-11-01','2026-11-02');
    await page.click('#lockBtn');await page.click('[data-tab="overall"]');
    assert.equal(await page.locator('#overallSummary .value').innerText(),'₹4,629');
    assert.match(await page.locator('#storyRangeLabel').innerText(),/Automatic/);
    assert.equal(await page.inputValue('#editId'),'');
    assert.deepEqual(errors,[]);
  }finally{await context.close();}
});

test('Overall combines all months and category totals independent of the Overview month',async()=>{
  const {context,page,errors}=await setup();
  try{
    await openMonth(page,'2026-08');
    await page.click('[data-tab="overall"]');
    assert.match(await page.locator('#overallSummary .value').innerText(),/₹3,246.3/);
    assert.match(await page.locator('#overallSummary').innerText(),/3[\s\S]*months with entries/);
    assert.match(await page.locator('#overallSummary').innerText(),/7[\s\S]*expenses recorded/);
    assert.match(await page.locator('#overallSummary').innerText(),/₹1,082.1[\s\S]*average per logged month/);
    assert.match(await page.locator('#overallCategories').innerText(),/Food[\s\S]*₹1,246.3/);
    assert.match(await page.locator('#overallCategories').innerText(),/Sports[\s\S]*₹2,000/);
    await page.locator('[data-overall-category="Food"]').click();
    assert.match(await page.locator('#overallCategories .cat-detail').innerText(),/₹1,246.3/);
    assert.deepEqual(errors,[]);
  }finally{await context.close();}
});

test('monthly and running-total graphs include missing months and support keyboard drill-down',async()=>{
  const {context,page,errors}=await setup();
  try{
    await page.click('[data-tab="overall"]');
    assert.equal(await page.locator('[data-chart-month]').count(),4);
    assert.match(await page.locator('[data-chart-month="2026-09"]').getAttribute('aria-label'),/₹0/);
    await page.click('[data-graph-mode="cumulative"]');
    assert.match(await page.locator('[data-chart-month="2026-08"]').getAttribute('aria-label'),/₹806 running total/);
    assert.match(await page.locator('[data-chart-month="2026-09"]').getAttribute('aria-label'),/₹806 running total/);
    assert.match(await page.locator('[data-chart-month="2026-10"]').getAttribute('aria-label'),/₹1,006 running total/);
    assert.match(await page.locator('[data-chart-month="2026-11"]').getAttribute('aria-label'),/₹3,246.3 running total/);
    await page.locator('[data-chart-month="2026-10"]').focus();
    await page.keyboard.press('Enter');
    assert.match(await page.locator('#overallChartDetail').innerText(),/October 2026 · ₹1,006/);
    await page.click('#openOverallMonth');
    assert.equal(await page.locator('#overviewMonthLabel').innerText(),'October 2026');
    assert.match(await page.locator('#overviewCards').innerText(),/₹200/);
    assert.deepEqual(errors,[]);
  }finally{await context.close();}
});

test('Money Story empty state and tracking badges work with the saving game removed',async()=>{
  const {context,page,errors}=await setup({entries:[],nextId:1});
  try{
    const before=await getData(page);
    await page.click('[data-tab="overall"]');
    assert.equal(await page.locator('#overallSummary .value').innerText(),'₹0');
    assert.equal(await page.locator('.habit-badge.earned').count(),0);
    assert.match(await page.locator('#overallChart').innerText(),/first expense/);
    assert.ok(!(await page.locator('#tab-overall').innerText()).match(/NaN|Infinity|undefined/));
    assert.equal(await page.locator('#dailySwap,#swapResult').count(),0);
    assert.deepEqual(await getData(page),before);
    await page.click('#overallLogBtn');await page.fill('#fAmount','125');await page.click('#submitBtn');
    await page.click('[data-tab="overall"]');
    assert.equal(await page.locator('.habit-badge.earned').count(),1);
    assert.match(await page.locator('#overallSummary .value').innerText(),/₹125/);
    assert.deepEqual(errors,[]);
  }finally{await context.close();}
});

test('tracking streaks use local dates across month boundaries and exclude future entries',async()=>{
  const data={entries:['2026-10-30','2026-10-31','2026-11-01','2026-11-22','2026-11-23','2026-11-24'].map((date,i)=>entry(i+1,date,10)),nextId:20};
  const {context,page,errors}=await setup(data);
  try{
    await page.click('[data-tab="overall"]');
    assert.match(await page.locator('#habitProgress').innerText(),/5 days journaled/);
    assert.match(await page.locator('#habitProgress').innerText(),/Current logging streak: 2 days · Best: 3 days/);
    await page.clock.setFixedTime(new Date('2026-11-27T06:30:00Z'));await page.reload();
    await page.click('[data-tab="overall"]');
    assert.match(await page.locator('#habitProgress').innerText(),/Current logging streak: 0 days/);
    assert.deepEqual(errors,[]);
  }finally{await context.close();}
});

test('Overall updates after changes and resets selections and data on profile switch',async()=>{
  const {context,page,errors}=await setup();
  try{
    await add(page,{amount:'50'});await page.click('[data-tab="overall"]');
    assert.equal(await page.locator('#overallSummary .value').innerText(),'₹3,296.3');
    await page.click('[data-graph-mode="cumulative"]');
    await page.locator('[data-overall-category="Sports"]').click();
    await page.click('#lockBtn');
    await page.click('[data-tab="overall"]');
    assert.equal(await page.locator('[data-graph-mode="monthly"]').getAttribute('aria-pressed'),'true');
    assert.equal(await page.locator('#overallSummary .value').innerText(),'₹4,629');
    assert.equal(await page.locator('[data-overall-category][aria-expanded="true"]').count(),0);
    assert.deepEqual(errors,[]);
  }finally{await context.close();}
});

test('Overall graph scrolls within mobile bounds across years and safely renders custom categories',async()=>{
  const label='<img src=x onerror="window.bad=1">';
  const data={entries:[entry(1,'2024-01-01',1234,label,'<script>bad()</script>'),entry(2,'2026-11-23',99)],nextId:3};
  const {context,page,errors}=await setup(data);
  try{
    await page.setViewportSize({width:320,height:844});await page.click('[data-tab="overall"]');
    assert.equal(await page.locator('[data-chart-month]').count(),35);
    assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
    assert.equal(await page.locator('#tab-overall img,#tab-overall script').count(),0);
    await page.click('[data-graph-mode="cumulative"]');
    assert.match(await page.locator('[data-chart-month="2026-11"]').getAttribute('aria-label'),/₹1,333/);
    assert.deepEqual(errors,[]);
  }finally{await context.close();}
});

test('old service workers update automatically, preserve saved data/other caches, and work offline',async()=>{
  legacyMode=true;
  const {context,page,errors}=await setup(fixture(),{worker:true});
  try{
    await page.evaluate(()=>navigator.serviceWorker.ready);
    await page.evaluate(()=>caches.open('another-app-cache'));
    legacyMode=false;
    await page.evaluate(async()=>{const r=await navigator.serviceWorker.getRegistration();await r.update();}).catch(error=>{
      // The previous page's controllerchange handler deliberately reloads during this call.
      if(!error.message.includes('Execution context was destroyed')) throw error;
    });
    await page.waitForSelector('#categoryChips',{state:'attached'});
    assert.deepEqual(await getData(page),fixture());
    assert.ok((await page.evaluate(()=>caches.keys())).includes('another-app-cache'));
    await context.setOffline(true);await page.goto(url+'/?offline-test=1');
    await add(page,{amount:'50.25'});
    assert.equal((await getData(page)).entries.at(-1).amount,50.25);
    await page.reload();
    assert.equal((await getData(page)).entries.length,8);
    assert.deepEqual(errors,[]);
  }finally{legacyMode=false;await context.close();}
});
