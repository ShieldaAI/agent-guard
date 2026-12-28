import { createHash } from 'node:crypto';
import type { RoomSnapshot } from './control.js';

// The control page: one file, no libraries, nothing loaded from elsewhere. Every text on it goes
// through textContent, because arguments and names can come from a model.

const STYLE = String.raw`
:root{color-scheme:light dark;--bg:light-dark(#fff,#11141f);--ink:light-dark(#161a26,#eef0f7);--soft:light-dark(#565d70,#a9b0c4);--rule:light-dark(#d9dde8,#333a4f);--wash:light-dark(#f3f5fa,#1a1f2e);--ran:light-dark(#2145b8,#86a0ff);--wait:light-dark(#d98900,#f0ab2e);--no:light-dark(#cf2e1c,#ff7a68);--idle:light-dark(#c3c9d8,#454e68)}
*{box-sizing:border-box;min-width:0}body{margin:0;background:var(--bg);color:var(--ink);font:16px/1.5 Figtree,"Avenir Next","Segoe UI",system-ui,sans-serif;overflow-x:clip}
main,.top{max-width:1240px;margin:0 auto;padding:0 max(4vw,16px)}.top{padding-block:30px 6px;display:flex;flex-wrap:wrap;gap:14px 24px;align-items:flex-end;justify-content:space-between}
h1{margin:0;font-size:clamp(28px,3.6vw,42px);line-height:1.12;letter-spacing:-.02em;font-weight:800;text-wrap:balance}h2{margin:0 0 4px;font-size:24px;line-height:1.2;letter-spacing:-.01em;font-weight:800}h3{margin:0;font-size:18px;line-height:1.3}
p{margin:0;text-wrap:pretty}.soft{color:var(--soft)}section{padding:26px 0 8px}.top p{font-size:17px}.top>div:first-child{flex:1 1 560px}.all{display:grid;gap:6px;width:250px}.all small,.do small{font-size:14px;line-height:1.4}small.did{color:var(--ran);font-weight:500}.line{display:block;font-weight:400;padding:3px 0 0 18px}.advice{margin-top:10px;font-weight:700}.do details button{margin-top:6px}.wrong details{border:0;margin:0}.wrong summary{font-weight:400;font-size:14px;color:var(--soft);padding:2px 0}ul{list-style:none;margin:0;padding:0}
button{font:inherit;font-weight:700;min-height:44px;padding:0 16px;border-radius:8px;border:2px solid var(--ink);background:var(--bg);color:var(--ink);cursor:pointer}button.main{background:var(--ink);color:var(--bg)}button{white-space:nowrap}button.small{min-height:36px;padding:0 12px;font-size:14px}button:disabled{opacity:.45;cursor:default}:focus-visible{outline:3px solid var(--wait);outline-offset:2px}
svg.i{width:20px;height:20px;flex:none;fill:none;stroke:currentColor;stroke-width:1.8;stroke-linecap:round;stroke-linejoin:round}
.cards{display:grid;gap:12px;margin-top:12px}.card{border:2px solid var(--rule);border-radius:12px;padding:16px 18px;display:grid;grid-template-columns:minmax(0,1fr) auto;gap:10px 24px;align-items:start}.card .say{font-size:19px;font-weight:700;line-height:1.35}.card dl{margin:8px 0 0;display:grid;grid-template-columns:max-content minmax(0,1fr);gap:2px 14px;font-size:15px}.card dt{color:var(--soft)}.card dd{margin:0;white-space:pre-wrap;overflow-wrap:anywhere}.card dd.long{max-height:420px;overflow:auto;border-bottom:2px solid var(--rule)}.card .do{display:grid;gap:8px;width:250px}.card.odd{border-color:var(--no)}.warn{display:flex;gap:8px;color:var(--no);font-weight:700;margin-bottom:6px}.card details{border:0;margin-top:4px}.card summary{padding:4px 0;font-weight:400;color:var(--soft)}
.wrong{margin-top:12px;border-top:1px solid var(--rule)}.wrong li.rest{display:block;padding:0}.rest details{margin:0;border:0}.wrong li{display:grid;grid-template-columns:24px minmax(0,1fr);gap:12px;padding:12px 0;border-bottom:1px solid var(--rule)}.wrong svg{margin-top:2px}.wrong b{font-weight:700}.now{color:var(--no)}.look{color:var(--soft)}.tidy{color:var(--soft)}
.short{margin:8px 0 14px;font-size:17px}.short li{margin-top:4px}
.team{margin-top:14px;border-top:2px solid var(--ink)}.row,.head{display:grid;grid-template-columns:minmax(0,1.05fr) minmax(0,1.25fr) minmax(0,1.25fr) minmax(0,.9fr);gap:8px 26px;padding:16px 0;border-bottom:1px solid var(--rule)}.head{position:sticky;top:0;background:var(--bg);z-index:1;padding:9px 0;font-weight:700;font-size:15px}.head span{display:inline-flex;gap:8px;align-items:center}.row.paused>:not(.who){opacity:.45}.who .job{color:var(--soft);font-size:15px;line-height:1.4;margin:2px 0 8px}.who .n{font-size:14px;font-weight:700}
.can{display:grid;gap:9px;align-content:start}.can li{display:grid;grid-template-columns:20px minmax(0,1fr);gap:9px;line-height:1.35}.can small{display:block;color:var(--soft);font-size:14px;overflow-wrap:anywhere}.can .off{text-decoration:line-through;color:var(--soft)}.can .t{color:var(--soft)}.none{color:var(--soft)}
#extra{padding:14px 0 0}.bar{display:flex;gap:2px;height:8px;margin-top:8px;max-width:220px}.bar i{display:block;min-width:2px;border-radius:2px}
.sum{display:flex;flex-wrap:wrap;gap:4px 26px;margin:8px 0 4px}.sum b{font-size:24px;font-weight:800;margin-right:6px;font-variant-numeric:tabular-nums}.sum svg{width:16px;height:16px;vertical-align:-1px;margin-right:6px}
#board{display:block;width:100%}#board text{font-family:inherit;fill:var(--ink)}.play{display:flex;gap:14px;align-items:center;margin-top:8px}.play input{flex:1;height:44px;accent-color:var(--ran)}#told{min-height:28px;margin-top:6px}
details{margin-top:12px;border-top:1px solid var(--rule)}summary{cursor:pointer;font-weight:700;padding:12px 0}.log{font-size:15px;max-height:420px;overflow:auto}.log li{display:grid;grid-template-columns:74px 18px minmax(0,1fr);gap:8px;padding:5px 0;border-bottom:1px solid var(--rule)}.log time{color:var(--soft);font-variant-numeric:tabular-nums}.log svg{width:14px;height:14px;margin-top:5px}
.tools{display:grid;grid-template-columns:repeat(auto-fill,minmax(300px,1fr));gap:8px 28px}.tools li{display:flex;gap:10px;align-items:center;justify-content:space-between;padding:4px 0}.tools span{display:flex;gap:9px;align-items:center}
footer{max-width:1240px;margin:20px auto 0;padding:16px max(4vw,16px) 40px;color:var(--soft);font-size:14px}[hidden]{display:none!important}
@media(max-width:820px){.head{display:none}.row{grid-template-columns:minmax(0,1fr)}.can[data-h]:not(:empty)::before{content:attr(data-h);font-weight:700;font-size:14px;color:var(--soft)}.can.empty{display:none}.card{grid-template-columns:minmax(0,1fr)}.card .do{width:auto}#picture{display:none!important}}
`;

const SCRIPT = String.raw`
(function(){'use strict';
var $=function(i){return document.getElementById(i)},NS='http://www.w3.org/2000/svg';
function h(tag,p){var e=document.createElement(tag);for(var k in p||{})e[k]=p[k];for(var i=2;i<arguments.length;i++)if(arguments[i]!=null)e.append(arguments[i]);return e}
function s(tag,a){var e=document.createElementNS(NS,tag);for(var k in a||{})e.setAttribute(k,a[k]);for(var i=2;i<arguments.length;i++)e.append(arguments[i]);return e}
function cap(t){t=String(t).replace(/[-_]+/g,' ');return t.charAt(0).toUpperCase()+t.slice(1)}
// Characters that turn text around or hide it are written out: a card must show what will be sent.
function seen(t){return String(t).replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u00ad\u061c\u200b-\u200f\u2028-\u202f\u2060-\u206f\ufeff]/g,function(c){return '[U+'+c.charCodeAt(0).toString(16).toUpperCase().padStart(4,'0')+']'})}
function sent(t){return t.charAt(0).toUpperCase()+t.slice(1)}
function num(n){return n.toLocaleString('en-US')}
function many(n,one,more){return num(n)+' '+(n===1?one:more)}
var ICON={read:'M2 12s3.6-6.5 10-6.5S22 12 22 12s-3.6 6.5-10 6.5S2 12 2 12zM12 9.2a2.8 2.8 0 1 0 0 5.6 2.8 2.8 0 0 0 0-5.6z',change:'M4 20l1-4.5L16.5 4 20 7.500 8.500 19 4 20zM14 6.500l3.500 3.500',run:'M7 4.500l12 7.500-12 7.500z',send:'M3 11.500L21 3.500l-6.500 17-3.500-7zM11 13.500l10-10',pay:'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18zM15 9.200c-.6-1-1.700-1.500-3-1.500-1.700 0-3 .8-3 2.100 0 3 6 1.400 6 4.400 0 1.300-1.300 2.200-3 2.200-1.400 0-2.600-.6-3.100-1.700M12 6v12',now:'M12 3.500L22 20.500H2zM12 10v5M12 17.800v.2',look:'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18zM12 7.500v6M12 16.500v.2',tidy:'M5 12h14'};
var EFFECT={read:'Reads',change:'Changes something',run:'Runs something',send:'Sends something out',pay:'Spends money'};
function icon(k,label){var e=s('svg',{viewBox:'0 0 24 24','class':'i'});if(label){e.setAttribute('role','img');e.setAttribute('aria-label',label);e.append(s('title',{},label))}else e.setAttribute('aria-hidden','true');e.append(s('path',{d:ICON[k]}));return e}
var KIND={ran:'ran',waiting:'wait',refused:'no',declined:'no',failed:'no',expired:'no'};
function mark(k,x,y,r){return k==='ran'?s('circle',{cx:x,cy:y,r:r,fill:'var(--ran)',stroke:'var(--bg)','stroke-width':2}):k==='wait'?s('circle',{cx:x,cy:y,r:r-.5,fill:'var(--bg)',stroke:'var(--wait)','stroke-width':3.5}):s('path',{d:'M'+(x-r+1)+' '+(y-r+1)+'L'+(x+r-1)+' '+(y+r-1)+'M'+(x+r-1)+' '+(y-r+1)+'L'+(x-r+1)+' '+(y+r-1),stroke:'var(--no)','stroke-width':3.5,'stroke-linecap':'round',fill:'none'})}
function dot(k){var e=s('svg',{viewBox:'0 0 18 18','aria-hidden':'true'});e.append(mark(k,9,9,7));return e}
var room,tool={},live=false,may=false,all=false,who={all:[],own:[]},you='',key='',busy=false,last='';
function names(on){var n=on.map(function(o){return o.name});return n.length>4?n.slice(0,3).join(', ')+' and '+many(n.length-3,'more','more'):n.join(', ')}
function place(ev){if(!ev.on)return'';var r=room.roles.find(function(x){return x.role===ev.role}),c=r&&r.can.find(function(x){return x.tool===ev.tool}),o=c&&c.on.find(function(x){return x.id===ev.on});return o?o.name:ev.on}
function agentName(ev){return cap(ev.role)+(ev.agent!==ev.role?' ('+ev.agent+')':'')}
var WHY={GRANT_DENIED:'it has no permission for that',POLICY_DENIED:'a rule, a pause or a switch stopped it',TASK_REVOKED:'the agent was stopped',TASK_EXPIRED:'its time is up',RECIPIENT_DENIED:'it may not send to that address',CALL_BUDGET_EXCEEDED:'it has used all its calls',SENSITIVE_EGRESS_DENIED:'it had read private data and wanted to send something out',ARGUMENT_INVALID:'the request was not filled in properly',APPROVAL_QUEUE_FULL:'too many questions were already waiting',TOOL_UNKNOWN:'there is no such tool'};
function told(ev){var d=tool[ev.tool]?tool[ev.tool].does:'use a tool that does not exist',p=place(ev),what=d+(p?' ('+p+')':''),who=agentName(ev);
 if(ev.status==='ran')return who+' did: '+what+'.'+(ev.by?' '+ev.by+' said yes'+(ev.standing?' to the next few earlier':'')+'.':'');
 if(ev.status==='waiting')return who+' asked to '+what+'. Waiting for an answer.';
 if(ev.status==='refused')return who+' wanted to '+what+'. Stopped: '+(WHY[ev.code]||'the guard said '+(ev.code||'no'))+'.';
 if(ev.status==='declined')return who+' asked to '+what+'. A person said no.';
 if(ev.status==='expired')return who+' asked to '+what+(ev.code==='TASK_REVOKED'?'. The agent was stopped before anyone answered.':'. Nobody answered in time.');
 return who+' started to '+what+', and it failed.'}
function clock(t){return new Date(t).toLocaleTimeString([],{hour:'2-digit',minute:'2-digit',second:'2-digit',hour12:false})}
function ago(ms){var m=Math.floor(ms/60000);return m<1?'just now':m<60?many(m,'minute ago','minutes ago'):m<1440?many(Math.floor(m/60),'hour ago','hours ago'):many(Math.floor(m/1440),'day ago','days ago')}

function post(route,body){busy=true;return fetch(route,{method:'POST',headers:{authorization:'Bearer '+key,'content-type':'application/json'},body:JSON.stringify(body||{})}).then(function(r){return r.json().then(function(v){if(!r.ok)throw new Error(v.error||r.status);return v})}).finally(function(){busy=false})}
function act(button,route,body,after){button.disabled=true;post(route,body).then(function(v){if(after)after(v);last='';return poll()}).catch(function(e){button.disabled=false;note(e.message==='APPROVAL_NOT_FOUND'?'That one is no longer waiting.':e.message==='ONLY_WATCHING'?'You can look, but not decide.':e.message==='NOT_YOURS'?'Only the person in charge can decide that.':'That did not work ('+e.message+').');poll()})}
function note(t){$('note').textContent=t;$('note').hidden=!t}
function button(text,cls,f){var b=h('button',{type:'button',textContent:text,className:cls||''});b.onclick=function(){f(b)};return b}

// Shows the first ones and folds the rest away; what someone opened stays open.
var opened={};function few(list,items,n){if(items.length<=n+1)return list.replaceChildren.apply(list,items);var d=h('details',{open:!!opened[list.id]},h('summary',{textContent:'Show '+(items.length-n)+' more'})),u=h('ul',{className:list.className});d.ontoggle=function(){opened[list.id]=d.open};u.append.apply(u,items.slice(n));d.append(u);list.replaceChildren.apply(list,items.slice(0,n).concat([h('li',{className:'rest'},d)]))}
function boss(w){return(room.roles.find(function(r){return r.role===w.role})||{}).owner}
function mine(w){return !boss(w)&&all||boss(w)===you}
function can(owner){return all||may&&!!owner&&owner===you}
// Who can say yes to this, from the people who have a link.
function whose(owner){if(!live)return owner?owner+' is in charge of this.':'';var can=who.all.concat(who.own.indexOf(owner)<0?[]:[owner]),others=can.filter(function(n){return n!==you}),me=others.length<can.length,l=others.length>3?others.slice(0,3).concat('others'):others;return (owner&&owner!==you&&can.indexOf(owner)<0?owner+' is in charge. ':'')+(me?others.length?(owner===you?'Yours to decide. ':'')+'You or '+l.join(' or ')+' can say yes.':'Only you can say yes.':l.length?'Only '+l.join(' or ')+' can say yes.':'Nobody can say yes.')}
function card(w){var who=agentName(w),owner=boss(w),dl=h('dl'),left=h('div',{},h('p',{className:'say',textContent:w.sentence?seen(w.sentence):who+' wants to '+w.does+': '+w.on}));
 left.append(h('p',{className:'soft',textContent:'Asked by '+who+' '+ago(room.at-w.since)+'. '+whose(owner)+(w.before?' People said yes to this '+many(w.before,'time','times')+' before.':'')}));
 function add(k,v,to){(to||dl).append(h('dt',{textContent:seen(k)}),h('dd',{textContent:seen(v),className:String(v).length>2500?'long':''}));if(String(v).length>2500)(to||dl).append(h('dt'),h('dd',{className:'soft',textContent:'Long text ('+num(String(v).length)+' characters): scroll in it to read the rest.'}))}
 if(w.warn){var wp=h('p',{className:'warn'},icon('now'),h('span',{textContent:seen(w.warn)}));left.prepend(wp)}
 if(w.advice)left.append(h('p',{className:'advice',textContent:seen(w.advice)}));
 var exact=w.show?h('dl'):dl;if(w.show)add('Permission',w.does+' ('+w.on+')',exact);
 if(w.recipient)add('Goes to',w.recipient,exact);if(w.version)add('Version',w.version,exact);
 if(w.args!==undefined&&(w.args===null||typeof w.args!=='object'||Array.isArray(w.args)))add('Request',typeof w.args==='string'?w.args:JSON.stringify(w.args),exact);else if(w.args)Object.keys(w.args).forEach(function(k){var v=w.args[k];if(v!==w.recipient)add(cap(k),typeof v==='string'?v:JSON.stringify(v),exact)});
 if(w.show)Object.keys(w.show).forEach(function(k){add(k,w.show[k])});
 if(dl.childNodes.length)left.append(dl);
 if(w.show&&exact.childNodes.length)left.append(h('details',{},h('summary',{textContent:'All details'}),exact));
 if(w.afterOutsideText&&!w.advice){var p=h('p',{className:'soft',textContent:'The agent wrote this after reading a message or document from outside. Check that it says what you want.'});p.style.marginTop='8px';left.append(p)}
 var li=h('li',{className:'card'+(w.warn?' odd':'')},left),stopped=room.roles.some(function(r){return r.role===w.role&&r.paused});
 if(can(boss(w))){var body={id:w.id,digest:w.digest},done=function(v){note(v.status==='ok'?'Done. '+who+' could '+w.does+'.':'You said yes, but it did not run: '+(WHY[v.code]||v.code||v.status)+'.')};
  var no=button('No',w.warn?'main':'',function(b){act(b,'/api/decline',{id:w.id},function(){note('You said no. Nothing was done.')})}),yes=button(w.warn?'Yes, despite the warning':w.advice?'Yes, I have checked':'Yes, do it','',function(b){if((w.warn||w.advice)&&!b.sure){var was=b.textContent;b.sure=true;b.textContent='Sure? Press again for yes';setTimeout(function(){b.sure=false;b.textContent=was},6000);return}act(b,'/api/approve',body,done)});
  if(stopped)li.append(h('p',{className:'do soft',textContent:cap(w.role)+' is paused. Let it work again to answer this.'}));else li.append(h('div',{className:'do'},w.warn?no:yes,w.warn?yes:no,h('small',{className:'soft',textContent:'Yes: it happens now. No: it does not happen. Not sure? Leave it, nothing happens until someone answers.'})));
  if(w.canRepeat&&!w.warn&&!stopped)li.lastChild.append(h('details',{},h('summary',{textContent:'Let it do the next few alone'}),h('small',{textContent:'Then '+who+' may '+w.does+' ('+w.on+') 5 more times in the next hour without a question.'}),button('Yes, and 5 more','small',function(b){act(b,'/api/approve',Object.assign({next:{calls:5,minutes:60}},body),done)})))}
 return li}

function permission(r,c,on,count,label,verb){var t=h('span',{className:c.off?'off':'',textContent:sent(c.does)}),box=h('div',{},t),bits=[names(on)];if(c.off)bits.push('switched off');box.append(h('small',{textContent:bits.join(' · ')}));if(c.askAfter&&!on[0].ask)box.append(h('small',{textContent:'At most '+many(c.askAfter,'time','times')+' in '+many(r.hours,'hour','hours')+', then it has to ask'}));if(c.because&&!on[0].ask)box.append(h('small',{textContent:'No question asked, because '+c.because}));if(count)box.append(h('small',{className:'did',textContent:verb+many(count,label[0],label[1])+' so far'}));return h('li',{},icon(c.effect,EFFECT[c.effect]),box)}
function column(title,items,empty){var u=h('ul',{className:'can'+(items.length?'':' empty')});u.setAttribute('data-h',title);if(items.length)u.append.apply(u,items);else u.append(h('li',{className:'none'},h('span'),h('span',{textContent:empty})));return u}
// The questions people ask first, answered before the table.
function short(){var free=[],pays=[],spend=[];room.roles.forEach(function(r){r.can.forEach(function(c){if(c.effect!=='send'&&c.effect!=='pay'||c.off)return;var f=c.on.filter(function(o){return !o.ask}),line=cap(r.role)+': '+c.does+' ('+names(f.length?f:c.on)+(c.askAfter?', at most '+many(c.askAfter,'time','times')+' in '+many(r.hours,'hour','hours'):'')+')';if(c.effect==='pay'){if(f.length)spend.push(line);var a=c.on.filter(function(o){return o.ask});if(a.length)pays.push(cap(r.role)+': '+c.does+' ('+names(a)+')')}else if(f.length)free.push(line)})});
 function item(q,a){return h('li',{},h('b',{textContent:q+' '}),a.length>6?a.slice(0,5).join('; ')+'; and '+(a.length-5)+' more':a.join('; ')||'Nobody')}
 $('short').replaceChildren.apply($('short'),[item('Who can spend money without asking a person?',spend),item('Who can spend money after a person says yes?',pays),item('Which emails, posts or messages go out without asking a person?',free.length?free:['None. Each one needs a yes first.'])])}
function row(r){var own=[],ask=[],tried=[];
 r.can.forEach(function(c){var a=c.on.filter(function(o){return o.ask}),f=c.on.filter(function(o){return !o.ask});if(f.length)own.push(permission(r,c,f,c.ran,['time','times'],'Done '));if(a.length)ask.push(permission(r,c,a,c.asked,['time','times'],'Asked '));});
 var tries=r.tried.slice().sort(function(a,b){return b.times-a.times}),rest=tries.length>4?tries.slice(3):[];if(rest.length)tries=tries.slice(0,3);tries.forEach(function(t){tried.push(h('li',{className:'t'},icon(tool[t.tool].effect),h('div',{},sent(t.does),h('small',{textContent:many(t.times,'time','times')}))))});
 if(rest.length)tried.push(h('li',{},h('span'),h('small',{textContent:rest.length+' other things, '+many(rest.reduce(function(n,t){return n+t.times},0),'time','times')})));
 var who=h('div',{className:'who'},h('h3',{textContent:cap(r.role)}),h('p',{className:'job',textContent:r.job+(r.owner?' In charge: '+r.owner+'.':'')}));
 who.append(h('p',{className:'job',textContent:'At most '+num(r.maxCalls)+' actions in '+many(r.hours,'hour','hours')+'.'}));
 if(r.agents!==1)who.append(h('p',{className:'n',textContent:r.agents?many(r.agents,'agent','agents'):'Not running'}));
 if(r.agents>1){var b=h('div',{className:'bar'});[['ran','ran'],['waiting','wait'],['refused','no']].forEach(function(k){if(r.counts[k[0]]){var i=h('i');i.style.flex=r.counts[k[0]];i.style.background='var(--'+k[1]+')';b.append(i)}});who.append(b)}
 if(can(r.owner))who.append(button(r.paused?'Let it work':'Pause','small',function(b){act(b,r.paused?'/api/resume':'/api/pause',{role:r.role},function(){note(cap(r.role)+(r.paused?' can work again.':' is paused. What it tries now is stopped; what was waiting stays here.'))})}));else if(r.paused)who.append(h('p',{className:'n',textContent:'Paused'}));if(can(r.owner)&&r.paused)who.insertBefore(h('p',{className:'n now',textContent:'Paused'}),who.lastChild);
 return h('div',{className:'row'+(r.paused?' paused':'')},who,column('Does without asking',own,'Nothing'),column('Has to ask a person first',ask,'Nothing'),column('Tried, and was stopped',tried,''))}

// The picture: agents, the guard, tools. A tool that sometimes asks is two lines, so a waiting call never looks like one that ran.
var pos=0,timer=0,geo,still=matchMedia('(prefers-reduced-motion:reduce)').matches;
function lanes(){var out=[];room.tools.forEach(function(t){var free=[],ask=[],users=0;room.roles.forEach(function(r){r.can.forEach(function(c){if(c.tool===t.tool){users++;c.on.forEach(function(o){(o.ask?ask:free).push(o)})}})});
  var tries=room.roles.some(function(r){return r.tried.some(function(x){return x.tool===t.tool})});if(!users&&!tries)return;
  var uniq=function(l){return names(l.filter(function(o,i){return l.findIndex(function(p){return p.id===o.id})===i}))};
  if(free.length&&ask.length){out.push({id:t.tool+'|f',tool:t,label:sent(t.does)+': '+uniq(free)});out.push({id:t.tool+'|a',tool:t,label:sent(t.does)+': '+uniq(ask)})}else out.push({id:t.tool+(ask.length?'|a':'|f'),tool:t,label:sent(t.does)})});return out}
function laneOf(ev){var r=room.roles.find(function(x){return x.role===ev.role}),c=r&&r.can.find(function(x){return x.tool===ev.tool});if(!c){var top=r?r.tried.slice().sort(function(a,b){return b.times-a.times}):[],at=top.findIndex(function(x){return x.tool===ev.tool});return top.length>3&&(at<0||at>1)?'*|x':ev.tool+'|x'}var o=c.on.find(function(x){return x.id===ev.on})||c.on.find(function(x){return x.id==='*'});return ev.tool+(o?(o.ask?'|a':'|f'):'|x')}
function states(n){var m={},count={ran:0,wait:0,no:0};room.events.slice(0,n).forEach(function(ev){var id=ev.role+' '+laneOf(ev),c=m[id]||(m[id]={ran:0,wait:0,no:0}),k=KIND[ev.status];if((ev.by&&!ev.standing)||ev.status==='declined'||ev.status==='expired'){if(c.wait){c.wait--;count.wait--}}c[k]++;count[k]++});return{m:m,count:count}}
var ruler=document.createElement('canvas').getContext('2d');
function layout(){var W=$('board').clientWidth,L=lanes(),y=34,last=null,agents=[];ruler.font='500 15px '+getComputedStyle(document.body).fontFamily;
 var wide=Math.min(W*.36,Math.max.apply(null,L.map(function(l){return ruler.measureText(l.label).width}).concat(60))+26);
 room.roles.slice().sort(function(a,b){return 0}).forEach(function(r){var slots=[];L.forEach(function(l){var c=r.can.find(function(x){return x.tool===l.tool.tool}),want=l.id.slice(-1)==='a';if(c&&c.on.some(function(o){return o.ask===want}))slots.push({lane:l.id,may:true})});var tr=r.tried.slice().sort(function(a,b){return b.times-a.times}),cut=tr.length>3?2:3;tr.slice(0,cut).forEach(function(t){slots.push({lane:t.tool+'|x',may:false,label:sent(t.does)})});if(tr.length>cut)slots.push({lane:'*|x',may:false,label:(tr.length-cut)+' other things'});r.can.forEach(function(c){if(room.events.some(function(e){return e.role===r.role&&laneOf(e)===c.tool+'|x'}))slots.push({lane:c.tool+'|x',may:false,label:sent(c.does)+', other'})});
  if(last!==null)y+=r.owner===last?2:12;var H=Math.max(40,slots.length*15+10);slots.forEach(function(q,i){q.y=y+H/2+(i-(slots.length-1)/2)*15});agents.push({r:r,y:y+H/2,slots:slots,first:r.owner&&r.owner!==last});last=r.owner||'';y+=H});
 var H=Math.max(y+14,L.length*24+50),ty={},step=(H-50)/Math.max(1,L.length);L.forEach(function(l,i){ty[l.id]=34+step*(i+.5)});return{W:W,H:H,left:170,gx:Math.round(W*.4),right:W-wide,agents:agents,lanes:L,ty:ty}}
function one(g,a,q){return'M'+g.left+' '+a.y+'C'+(g.left+(g.gx-g.left)*.6)+' '+a.y+' '+(g.left+(g.gx-g.left)*.4)+' '+q.y+' '+g.gx+' '+q.y}
function two(g,q){var m=g.gx+(g.right-g.gx)*.5,t=g.ty[q.lane];return'M'+g.gx+' '+q.y+'C'+m+' '+q.y+' '+m+' '+t+' '+g.right+' '+t}
function halo(e){e.style.paintOrder='stroke';e.style.stroke='var(--bg)';e.style.strokeWidth='5px';e.style.strokeLinejoin='round';return e}
function draw(){if(!$('board').clientWidth)return;var g=geo=layout(),st=states(pos),svg=$('board'),back=[],lines=[],top=[];svg.setAttribute('viewBox','0 0 '+g.W+' '+g.H);svg.style.height=g.H+'px';
 g.agents.forEach(function(a){a.slots.forEach(function(q){var c=st.m[a.r.role+' '+q.lane]||{ran:0,wait:0,no:0},k=c.wait?'wait':c.ran?'ran':c.no?'no':null,color=k?'var(--'+k+')':'var(--idle)';
   if(k||q.may)(k?lines:back).push(s('path',{d:one(g,a,q),fill:'none',stroke:color,'stroke-width':k?2.4:1.3}));
   if(q.may)(c.ran?lines:back).push(s('path',Object.assign({d:two(g,q),fill:'none',stroke:c.ran?'var(--ran)':'var(--idle)','stroke-width':c.ran?2.4:1.3},q.lane.slice(-1)==='a'&&!c.ran?{'stroke-dasharray':'2 5'}:{})));
   if(k)top.push(mark(k,g.gx,q.y,6));else if(q.may)top.push(s('circle',{cx:g.gx,cy:q.y,r:2.2,fill:'var(--bg)'}));
   var n=k==='no'?c.no:k?c[k]:0,t=(k==='no'&&q.label?q.label:'')+(n>1?' ×'+num(n):'');if(t.trim()){var e=halo(s('text',{x:g.gx+16,y:q.y+4.5,'font-size':13,'font-weight':700},t.trim()));if(k==='no')e.style.fill='var(--no)';top.push(e)}});
  top.push(s('text',{x:g.left-12,y:a.y+(a.r.owner?-1:5),'text-anchor':'end','font-size':16,'font-weight':700},cap(a.r.role)));if(a.r.owner){var o=s('text',{x:g.left-12,y:a.y+15,'text-anchor':'end','font-size':13},a.r.owner);o.style.fill='var(--soft)';top.push(o)}top.push(s('circle',{cx:g.left,cy:a.y,r:4,fill:'var(--ink)'}))});
 g.lanes.forEach(function(l){var y=g.ty[l.id],t=l.label,e;var cut=t.lastIndexOf(': '),end=cut>0?t.slice(cut):'',start=cut>0?t.slice(0,cut):t,fits=function(x){return ruler.measureText(x).width<=g.W-g.right-14};if(!fits(t)){while(start.length>8&&!fits(start+'…'+end))start=start.slice(0,-1);t=start.trimEnd()+'…'+end;while(!fits(t)&&t.length>4)t=t.slice(0,-2);if(!t.endsWith(end))t=t.trimEnd()+'…'}e=s('text',{x:g.right+12,y:y+5,'font-size':15,'font-weight':500},t);if(l.tool.off)e.setAttribute('text-decoration','line-through');top.push(s('circle',{cx:g.right,cy:y,r:4,fill:'var(--ink)'}),e)});
 var head=[['Agents',g.left-12,'end'],['Agent Guard',g.gx,'middle'],['What they can do',g.right+12,'start']].map(function(x){var e=s('text',{x:x[1],y:14,'text-anchor':x[2],'font-size':13},x[0]);e.style.fill='var(--soft)';return e});
 svg.replaceChildren.apply(svg,back.concat([s('rect',{x:g.gx-13,y:22,width:26,height:g.H-32,rx:13,fill:'var(--ink)',opacity:.12})],lines,top,head,[s('g',{id:'fly'})]))}
function sums(c,all){var end=all?[['no',all.refused,'stopped'],['no',all.declined,'answered with no'],['no',all.expired,'not answered in time'],['no',all.failed,'failed halfway']].filter(function(x,i){return x[1]||!i}):[['no',c.no,'stopped']];$('sum').replaceChildren.apply($('sum'),[['ran',c.ran,'done'],['wait',c.wait,'waiting for a person']].concat(end).map(function(x){return h('li',{},dot(x[0]),h('b',{textContent:num(x[1])}),x[2])}))}
function shown(){draw();var whole=pos>=room.events.length;if(whole){sums({ran:room.counts.ran,wait:room.waitingTotal},room.counts);var total=Object.keys(room.counts).reduce(function(n,k){return n+room.counts[k]},0);if(!timer)$('told').textContent=total>room.events.length?'The numbers count everything. The picture and the list show the last '+num(room.events.length)+'.':''}else sums(states(pos).count);$('seek').max=room.events.length;$('seek').value=pos}
function fly(ev,done){var a=geo&&geo.agents.find(function(x){return x.r.role===ev.role}),q=a&&a.slots.find(function(x){return x.lane===laneOf(ev)});if(!q||still||!$('fly'))return done();var paths=ev.by&&!ev.standing?[two(geo,q)]:ev.status==='ran'?[one(geo,a,q),two(geo,q)]:[one(geo,a,q)],d=s('circle',{r:7,fill:'var(--'+KIND[ev.status]+')'});$('fly').append(d);
 (function run(i){if(i===paths.length){d.remove();return done()}var p=s('path',{d:paths[i]}),len=p.getTotalLength(),t0=performance.now();(function f(t){var u=Math.min(1,Math.max(0,(t-t0)/(i?420:300))),z=p.getPointAtLength(len*u);d.setAttribute('cx',z.x);d.setAttribute('cy',z.y);u<1?requestAnimationFrame(f):run(i+1)})(t0)})(0)}
function halt(){clearTimeout(timer);timer=0;$('play').textContent=pos<room.events.length?'Play':'Replay';shown()}
function step(){if(pos>=room.events.length){$('told').textContent='';return halt()}var ev=room.events[pos];$('told').textContent=clock(ev.at)+'  '+told(ev);fly(ev,function(){if(!timer)return;pos++;shown();timer=setTimeout(step,pos<room.events.length?Math.min(900,Math.max(140,(room.events[pos].at-ev.at)/6)):0)})}

function render(){tool={};room.tools.forEach(function(t){tool[t.tool]=t});document.title=(room.waitingTotal&&live?'('+num(room.waitingTotal)+') ':'')+room.name+': agents';
 var first=function(a,b){return !!b.warn-!!a.warn||!!b.advice-!!a.advice},split=may&&room.roles.some(function(r){return r.owner===you}),top=room.waiting.filter(function(w){return !split||w.warn&&all||mine(w)}).sort(first),rest=room.waiting.filter(function(w){return top.indexOf(w)<0}),people=rest.map(boss).filter(function(n,i,l){return n&&l.indexOf(n)===i});
 var urgent=room.problems.filter(function(p){return p.level==='now'}).length,odd=(may&&!all?top:room.waiting).filter(function(w){return w.warn}).length;
 $('name').textContent=room.name+(live?'':', '+new Date(room.at).toLocaleString([],{dateStyle:'long',timeStyle:'short'}));
 $('status').textContent=room.paused?'Everyone is paused':room.waitingTotal?(split&&top.length&&rest.length?many(room.waitingTotal,'thing is','things are')+' waiting. '+(top.length===1?'One is':num(top.length)+' are')+' yours':many(room.waitingTotal,'thing is','things are')+' waiting for '+(may&&(all||top.length)?'your answer':may?'someone else':'an answer'))+(odd?', and '+(odd===1?'one looks':odd+' look')+' wrong':urgent?', and '+many(urgent,'more thing needs','more things need')+' you':''):urgent?many(urgent,'thing looks','things look')+' wrong':'Nothing needs you right now';
 var agents=room.roles.reduce(function(n,r){return n+r.agents},0);$('lead').textContent=many(agents,'AI agent','AI agents')+' at work. They can only do what is listed on this page; everything else is stopped.'+(room.waitingTotal?' The things waiting do not happen until someone says yes.':'');$('rules').replaceChildren.apply($('rules'),room.rules.map(function(t){return h('li',{textContent:t})}));$('extra').hidden=!room.rules.length;
 $('all').hidden=!may||room.paused&&!all;$('all').textContent=room.paused?'Let everyone work':'Pause everyone';$('allsays').hidden=!may;$('allsays').textContent=room.paused?'Nobody can do anything now.'+(all?'':' Only '+who.all.join(' or ')+' can start them again.'):'Stops all agents until '+(all?'you press it again':who.all.join(' or ')+' starts them again')+'. Things waiting stay waiting, and cannot be answered until then.';
 $('waiting').hidden=!room.waiting.length;few($('cards'),top.map(card),top.length>8?5:8);$('others').hidden=!rest.length;$('whose').replaceChildren.apply($('whose'),[num(rest.length)+(top.length?' more':'')+(people.length?' for '+(people.length>4?'others':people.length>1?people.slice(0,-1).join(', ')+' and '+people[people.length-1]:people[0]):'')+'. '+(all?'You can answer '+(rest.length===1?'it':'them')+' too. ':'')+'Open for details.'].concat(rest.slice(0,5).map(function(w){return h('span',{className:'line',textContent:(boss(w)?boss(w)+': ':'')+(w.sentence?seen(w.sentence):agentName(w)+' wants to '+w.does)+', '+ago(room.at-w.since)})}),rest.length>5?[h('span',{className:'line',textContent:'and '+num(rest.length-5)+' more'})]:[]));if(rest.length&&!top.length)$('others').open=true;few($('othercards'),rest.map(card),rest.length>8?5:8);$('more').textContent=room.waitingTotal>room.waiting.length?num(room.waitingTotal-room.waiting.length)+' more are waiting behind these. The oldest come first.':'';
 $('yes').hidden=!room.standing.length;$('yeslist').replaceChildren.apply($('yeslist'),room.standing.map(function(x){var li=h('li',{},h('span',{textContent:cap(x.role)+' may '+x.does+' ('+x.on+') '+many(x.left,'more time','more times')+' until '+clock(x.until).slice(0,5)+'. '+x.by+' said yes.'}));if(can(boss(x)))li.append(button('End it','small',function(b){act(b,'/api/end-standing',{id:x.id})}));return li}));
 few($('wrong'),room.problems.length?room.problems.map(function(p){var i=icon(p.level,p.level==='now'?'Act now':p.level==='look'?'Look at this':'When there is time');i.classList.add(p.level);return h('li',{},i,h('div',{},h('b',{textContent:p.text}),h('p',{className:'soft',textContent:p.fix}),p.change?h('details',{},h('summary',{textContent:'For the person who set up the agents'}),h('small',{className:'soft',textContent:'In the team file, '+p.change})):null))}):[h('li',{},h('span'),h('p',{textContent:'Nothing stands out. This checks for known patterns only; it is not proof that all is well.'}))],6);
 $('team').replaceChildren.apply($('team'),[h('div',{className:'head'},h('span',{textContent:'Agent'}),h('span',{},dot('ran'),'Does without asking'),h('span',{},dot('wait'),'Has to ask a person first'),h('span',{},dot('no'),'Tried, and was stopped'))].concat(room.roles.map(row)));$('team').querySelectorAll('.head svg').forEach(function(e){e.style.width='15px';e.style.height='15px'});
 short();$('tools').replaceChildren.apply($('tools'),room.tools.map(function(t){var li=h('li',{},h('span',{},icon(t.effect,EFFECT[t.effect]),sent(t.does)+(t.unused?' (nobody may)':'')+(t.off?' (off)':'')));if(all)li.append(button(t.off?'Switch on':'Switch off','small',function(b){act(b,'/api/switch',{tool:t.tool,on:t.off})}));return li}));
 $('log').replaceChildren.apply($('log'),room.events.slice().reverse().slice(0,300).map(function(ev){return h('li',{},h('time',{textContent:clock(ev.at)}),dot(KIND[ev.status]),h('span',{textContent:told(ev)}))}));
 $('happened').hidden=!room.events.length}
$('play').onclick=function(){if(timer)return halt();if(pos>=room.events.length)pos=0;timer=1;shown();$('play').textContent='Pause';step()};
$('seek').oninput=function(e){clearTimeout(timer);timer=0;$('play').textContent='Play';pos=+e.target.value;shown();var ev=room.events[pos-1];$('told').textContent=ev?clock(ev.at)+'  '+told(ev):''};
$('all').onclick=function(){act($('all'),room.paused?'/api/resume':'/api/pause',{},function(){$('all').disabled=false})};
var boardWatch=new ResizeObserver(function(){if(room&&geo&&$('board').clientWidth!==geo.W)shown();else if(room&&!geo)shown()});boardWatch.observe($('board'));

function poll(){return post('/api/state').then(function(v){all=v.may==='decide';may=all||v.may==='own';who=v.answers;you=v.you;$('you').textContent=may?'Signed in as '+v.you+'.'+(all?'':' You answer for your own agents.'):'You are signed in as '+v.you+' and can look, not answer.';
 // Redrawn only when something changed, so a button does not move under someone's finger.
 var same=JSON.stringify(Object.assign({},v.room,{at:0}));if(same===last)return;last=same;var atEnd=!room||pos>=room.events.length;room=v.room;if(atEnd)pos=room.events.length;var typing=document.activeElement&&document.activeElement.closest('.card,.row,.tools');if(typing&&document.activeElement.matches(':focus-visible')&&!document.activeElement.disabled){last='';if($('waiting').contains(document.activeElement))return}render();if(!timer)shown()}).catch(function(e){if(e.message==='UNAUTHENTICATED'){note('This page needs your own link: open the address with your key after the #.');$('status').textContent='Not signed in';clearInterval(polling)}else note('No answer from the control room. What you see may be old.')})}
var given=$('data').textContent.trim(),polling;
if(given){room=JSON.parse(given);pos=room.events.length;$('player').hidden=false;$('picture').open=true;render();shown()}
else{live=true;$('player').hidden=false;try{key=location.hash.slice(1)||sessionStorage.getItem('agent-guard-key')||'';sessionStorage.setItem('agent-guard-key',key)}catch(e){key=location.hash.slice(1)}
 // Out of the address bar, so it is not in a screenshot or a copied link.
 history.replaceState(null,'','/');polling=setInterval(function(){if(!busy&&!document.hidden)poll()},1500);poll()}
})();
`;

const BODY = String.raw`<div class="top"><div><p class="soft" id="name"></p><h1 id="status">Opening…</h1><p class="soft" id="lead"></p><p class="soft" id="you"></p></div><div class="all"><button id="all" type="button" hidden></button><small class="soft" id="allsays" hidden></small></div></div>
<main><p id="note" role="status" hidden></p>
<section id="waiting" hidden><h2>Waiting for an answer</h2><ul class="cards" id="cards"></ul><details id="others" hidden><summary id="whose"></summary><ul class="cards" id="othercards"></ul></details><p class="soft" id="more"></p></section>
<section id="yes" hidden><h2>Yes for the next few</h2><ul class="tools" id="yeslist"></ul></section>
<section id="problems"><h2>Worth knowing</h2><ul class="wrong" id="wrong"></ul></section>
<section id="who"><h2>Who may do what</h2><ul class="short" id="short"></ul><div class="team" id="team"></div><div id="extra" hidden><h3>More rules</h3><ul id="rules"></ul></div></section>
<section id="happened" hidden><h2>What happened</h2><ul class="sum" id="sum"></ul><details id="picture"><summary>Show it as a picture</summary><svg id="board" role="img" aria-label="Agents on the left, the guard in the middle, what they can do on the right. Lines show each permission and what happened to its calls. The same is in the list below."></svg><div class="play" id="player" hidden><button id="play" type="button">Replay</button><input id="seek" type="range" min="0" value="0" aria-label="Position in the history"></div><p id="told" aria-live="off"></p></details><details><summary>Everything that happened, newest first</summary><ul class="log" id="log"></ul></details></section>
<details><summary>Switch one thing off for all agents, such as sending email</summary><ul class="tools" id="tools"></ul></details></main>
<footer>Made by Agent Guard. It checks every action against the same list this page shows.</footer>`;

const hash = (value: string): string => `'sha256-${createHash('sha256').update(value).digest('base64')}'`;
const POLICY = `default-src 'none'; script-src ${hash(SCRIPT)}; style-src ${hash(STYLE)}; connect-src 'self'; base-uri 'none'; form-action 'none'`;

/** @internal The page, empty for the live server or with a snapshot in it. */
export function controlPage(snapshot: RoomSnapshot | null): { html: string; policy: string } {
  // JSON inside a script element: `<` is escaped so no text in it can close the element.
  const data = snapshot === null ? '' : JSON.stringify(snapshot).replaceAll('<', '\\u003c');
  return {
    policy: `${POLICY}; frame-ancestors 'none'`,
    html: `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><meta http-equiv="Content-Security-Policy" content="${POLICY}"><meta name="robots" content="noindex"><title>Agents</title><style>${STYLE}</style></head><body>${BODY}<script type="application/json" id="data">${data}</script><script>${SCRIPT}</script></body></html>
`,
  };
}

/**
 * The page as one file that needs no server: a report to send or to host. It shows the moment
 * the snapshot was taken and has no buttons. Take the snapshot with `{ arguments: false }`
 * unless the arguments of waiting calls may be seen by everyone who gets the file.
 */
export function controlReport(snapshot: RoomSnapshot): string {
  return controlPage(snapshot).html;
}
