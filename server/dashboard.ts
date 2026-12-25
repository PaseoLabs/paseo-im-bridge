interface Asset {
  type: string;
  body: string;
}

const html = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Paseo IM Bridge</title><link rel="stylesheet" href="/ui/style.css"><script src="/ui/app.js" defer></script></head>
<body><main><header><div><h1>Paseo IM Bridge</h1><p>飞书话题与 Paseo 工作区</p></div><span id="overall" class="badge">未认证</span></header>
<section id="login"><h2>打开控制台</h2><p>选择本机的只读凭据文件，或输入该路由的 Token。</p>
<label for="token-file">路由凭据文件（.token）</label><input id="token-file" type="file" accept=".token,text/plain">
<form id="login-form"><label for="token">或输入路由 Token</label><div class="controls"><input id="token" type="password" autocomplete="off" spellcheck="false"><button type="submit">查看状态</button></div></form>
<p class="hint">页面只展示该凭据授权的一条路由；不展示消息正文、App Secret、Token 或工具日志。</p></section>
<p id="notice" role="status" aria-live="polite">等待认证。</p>
<div id="content" hidden><div class="toolbar"><span id="updated"></span><div><button id="refresh" type="button">刷新</button><button id="logout" type="button" class="secondary">退出</button></div></div>
<div class="cards"><section><h2>飞书长连接</h2><strong id="feishu">—</strong></section><section><h2>Paseo 连接</h2><strong id="paseo">—</strong></section><section><h2>待处理 / 执行中</h2><strong id="pending">—</strong></section><section><h2>需要关注</h2><strong id="attention">—</strong></section></div>
<section id="issues" hidden><div class="toolbar"><h2>异常处理</h2>
<label>筛选 <select id="category"><option value="">全部</option><option value="unknown">待核对</option><option value="failed">失败</option><option value="action">等待操作</option><option value="queued">自动重试</option></select></label></div>
<p class="hint">先核对执行记录和飞书回执。恢复命令需在本机停用 Bridge 后执行，页面只读。</p>
<div class="table-wrap"><table><thead><tr><th>状态 / 方向</th><th>记录 / 话题</th><th>处理建议 / 错误码</th><th>操作</th></tr></thead><tbody id="exceptions"></tbody></table></div></section>
<section id="diagnostics" hidden><h2>飞书接入</h2><button id="inspect" type="button">检查权限与群机器人</button>
<p class="hint">只查询当前路由。发现的机器人需要另行授权。</p><dl id="checks"></dl></section>
<section><h2>话题任务</h2><div class="table-wrap"><table><thead><tr><th>项目 / PR</th><th>最近处理</th><th>飞书投递</th><th>工作区</th><th>负责 Agent</th><th>飞书话题</th><th>最近消息</th></tr></thead><tbody id="tasks"></tbody></table></div></section>
<div class="columns"><section><h2>当前路由</h2><dl id="route"></dl></section><section><h2>脱敏配置</h2><dl id="configuration"></dl></section></div>
<section><h2>消息状态</h2><p class="hint">最近 50 条记录，按入队时间排序。Agent 已完成不等于飞书已发送；发送成功以出站 sent 和消息 ID 为准。unknown 不会自动重放。</p><div class="table-wrap"><table><thead><tr><th>入队时间</th><th>方向</th><th>状态</th><th>记录 / 消息 ID</th><th>Agent / 会话</th><th>Workspace</th><th>尝试</th><th>错误码</th></tr></thead><tbody id="activity"></tbody></table></div></section>
<section><h2>会话绑定</h2><p class="hint">最近 50 个已绑定会话；权限审批和 Agent 执行详情请在 Paseo 查看。</p><div class="table-wrap"><table><thead><tr><th>飞书会话根消息</th><th>Paseo Agent ID</th></tr></thead><tbody id="bindings"></tbody></table></div></section></div>
<footer>仅本机访问 · 每 5 秒刷新 · 无发送、重放、配置修改或权限审批功能</footer></main></body></html>`;

const css = `:root{color-scheme:light;--ink:#17263a;--muted:#52647a;--line:#dce5ef;--blue:#245fd6}*{box-sizing:border-box}[hidden]{display:none!important}body{margin:0;background:#f3f6fa;color:var(--ink);font:15px/1.6 "Inter",system-ui,-apple-system,sans-serif}main{max-width:1380px;margin:auto;padding:32px 28px}header,.toolbar,.controls{display:flex;align-items:center;justify-content:space-between;gap:16px}header{margin-bottom:24px}h1{font-size:28px;margin:0}h2{font-size:16px;margin:0 0 14px}p{margin:6px 0;color:var(--muted)}.eyebrow{letter-spacing:.14em;font-size:11px;font-weight:700;color:var(--blue)}section{background:white;border:1px solid var(--line);border-radius:12px;padding:22px;margin-bottom:18px}.badge{border:1px solid var(--line);padding:5px 12px;border-radius:24px;background:white;white-space:nowrap}.good{color:#13754b}.bad{color:#b33838}.cards{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:18px}.cards strong{font-size:23px}.cards h2{color:var(--muted);font-weight:500}.columns{display:grid;grid-template-columns:1fr 1fr;gap:18px}.toolbar{margin:16px 0}.toolbar span,.hint,footer{font-size:13px;color:var(--muted)}button{background:var(--blue);color:white;border:0;border-radius:7px;padding:10px 16px;cursor:pointer;font:inherit}button.secondary{background:#e8eef8;color:var(--ink);margin-left:8px}button:focus-visible,input:focus-visible{outline:3px solid #86adff;outline-offset:2px}input{font:inherit;border:1px solid var(--line);padding:9px;border-radius:6px;min-width:0}input[type=password]{flex:1;width:100%}input[type=file]{display:block;margin-bottom:20px;width:100%;max-width:600px}label{display:block;font-weight:600;margin:10px 0 5px}.controls{max-width:700px}dl{display:grid;grid-template-columns:125px minmax(0,1fr);gap:10px;margin:0}dt{color:var(--muted)}dd{margin:0;overflow-wrap:anywhere;font-family:ui-monospace,monospace;font-size:13px}.table-wrap{overflow:auto}table{width:100%;min-width:900px;border-collapse:collapse;font-size:13px;text-align:left}th{color:var(--muted);font-weight:600;background:#f7f9fc}th,td{padding:12px 10px;border-bottom:1px solid var(--line);vertical-align:top}td{max-width:290px;overflow-wrap:anywhere}td small{display:block;color:var(--muted)}.empty{text-align:center;padding:28px;color:var(--muted)}#notice{padding:10px 0;min-height:40px}footer{padding:12px 0}a{color:var(--blue)}#tasks td:first-child{font-weight:650}@media(max-width:850px){.cards{grid-template-columns:repeat(2,minmax(0,1fr))}.columns{grid-template-columns:1fr}}@media(max-width:520px){main{padding:20px 12px}h1{font-size:23px}header{align-items:flex-start}.cards{gap:10px}section{padding:16px}dl{grid-template-columns:95px minmax(0,1fr)}.toolbar{align-items:flex-start;flex-direction:column}.controls{flex-wrap:wrap}}`;

const js = String.raw`'use strict';
const $=id=>document.getElementById(id);
let token='',epoch=0,request;
const states={waiting_project:'等待选择项目',routed:'已选择项目',queued:'排队中',dispatching:'发送给 Agent',running:'Agent 执行中',permission:'等待 Paseo 审批',completed:'Agent 已完成',sent:'飞书已发送',sending:'正在发送',failed:'失败',unknown:'结果不明',abandoned:'已人工放弃'};
function text(id,value){$(id).textContent=value;}
function notice(message,bad=false){text('notice',message);$('notice').className=bad?'bad':'';}
function fields(id,pairs){const list=$(id);list.replaceChildren();for(const [label,value] of pairs){const dt=document.createElement('dt'),dd=document.createElement('dd');dt.textContent=label;dd.textContent=String(value??'—');list.append(dt,dd);}}
function cell(row,value,detail){const td=document.createElement('td');td.textContent=String(value??'—');if(detail){const small=document.createElement('small');small.textContent=detail;td.append(small);}row.append(td);return td;}
function empty(body,columns){const tr=document.createElement('tr'),td=cell(tr,'暂无记录');td.colSpan=columns;td.className='empty';body.append(tr);}
let issues=[],serverId;
function agentLink(td,server,id){
  const link=document.createElement('a');
  link.href='paseo://h/'+encodeURIComponent(server)+'/agent/'+encodeURIComponent(id);
  link.textContent='打开 Paseo';link.title=id;td.replaceChildren(link);
}
function guidance(item){
  if(item.state==='queued')return '自动重试 · '+new Date(item.nextAt).toLocaleString()+' · 已尝试 '+item.attempts+' 次';
  if(item.state==='permission')return '请在 Paseo 中处理权限请求';
  if(item.state==='waiting_project')return '请回到原话题选择项目';
  if(item.state==='unknown')return item.direction==='inbox'?'核对 Agent 是否已执行，避免重复提交':'核对飞书是否已收到，避免重复发送';
  if(item.recovery==='retry-workspace')return '确认未留下工作区、worktree 或 Agent 后再恢复';
  if(item.recovery==='retry-dispatch')return '未提交，自动重试已停止。排除故障并确认没有新指令后再恢复';
  return item.direction==='outbox'?'检查消息回执和飞书权限，核对同一话题后续投递':'核对 Agent、项目授权和工作区状态';
}
function showIssues(list,server){
  if(serverId===server&&JSON.stringify(issues)===JSON.stringify(list))return;
  serverId=server;issues=list;$('issues').hidden=!list.length;renderIssues();
}
function renderIssues(){
  const body=$('exceptions'),filter=$('category').value;body.replaceChildren();
  for(const item of issues){
    const category=['permission','waiting_project'].includes(item.state)?'action':item.state;
    if(filter&&filter!==category)continue;
    const row=document.createElement('tr');
    const state=cell(row,item.state==='queued'?'自动重试':states[item.state],item.direction==='inbox'?'飞书 → Agent':'Bridge → 飞书');
    if(['failed','unknown'].includes(item.state))state.className='bad';
    cell(row,item.id,item.conversation);cell(row,guidance(item),item.error);
    const action=cell(row,'—');
    if(item.agentId)agentLink(action,serverId,item.agentId);
    const command=item.recovery;
    if(item.direction==='inbox'&&item.state==='failed'&&['retry-dispatch','retry-workspace'].includes(command)&&/^om_[a-zA-Z0-9_-]+$/.test(item.id)){
      const details=document.createElement('details'),title=document.createElement('summary'),code=document.createElement('code');
      title.textContent='本机恢复命令';
      code.textContent='node dist/cli.js '+command+' --id '+item.id;
      details.append(title,code);if(!item.agentId)action.replaceChildren();action.append(details);
    }
    body.append(row);
  }
  if(!body.children.length)empty(body,4);
}
$('category').addEventListener('change',renderIssues);
function clear(){issues=[];serverId=undefined;$('category').value='';$('exceptions').replaceChildren();epoch++;token='';request?.abort();request=undefined;$('login').hidden=false;$('content').hidden=true;$('token').value='';$('token-file').value='';for(const id of ['route','configuration','tasks','activity','bindings','checks'])$(id).replaceChildren();text('overall','未认证');$('overall').className='badge';}
function render(data){$('login').hidden=true;$('content').hidden=false;text('overall',data.ready?'两端已连接':'连接未就绪');$('overall').className='badge '+(data.ready?'good':'bad');text('updated','数据时间：'+new Date(data.generatedAt).toLocaleString());text('feishu',data.connections.feishu??'未知');text('paseo',data.connections.paseo?.connected?'connected':'disconnected');const count=key=>data.counts[key]??0;text('pending',count('inbox.queued')+count('inbox.dispatching')+count('inbox.running')+count('outbox.queued')+count('outbox.sending'));text('attention',data.attention.length);showIssues(data.attention,data.configuration.serverId);
const r=data.route,c=data.configuration;fields('route',[['路由',r.id],['聊天类型',r.chatType==='p2p'?'私聊（p2p）':'群聊（group）'],['Chat ID',r.chatId],['默认 Agent 策略',r.agent.kind],['默认 Agent / Provider',r.agent.agentId??r.agent.provider],['凭据绑定的发送 Agent',c.callerAgentId],...(r.agent.modeId?[['初始权限模式',r.agent.modeId]]:[])]);
fields('configuration',[['应用',c.appId],['平台',c.domain],['Paseo Server',c.serverId],['可选项目',c.projects?.join('、')||'—'],['授权用户数',c.userCount],['授权机器人数',c.botCount],['允许提及数',c.mentionUserCount],['App Secret',c.appSecretConfigured?'已配置（不展示）':'未配置'],['Agent 路由凭据',c.outboundTokenConfigured?'已配置（不展示）':'未配置']]);
$('diagnostics').hidden=Boolean(c.callerAgentId);
const tasks=$('tasks');tasks.replaceChildren();
for(const task of data.tasks??[]){
  const row=document.createElement('tr');
  cell(row,task.project??'等待分配',task.pr?'PR #'+task.pr:undefined);
  const stale=task.state==='running' && Date.now()-(task.activeAt??task.updatedAt)>=1200000;
  const issue=({queued:'等待 Paseo 调度',unavailable:'暂时无法获取状态',permission:'等待审批'})[task.observation];
  cell(row,states[task.state]??task.state,[task.error,issue||(stale?'20 分钟无新进展':''),task.pendingEdits?'进度卡重试中':''].filter(Boolean).join(' · '));
  cell(row,task.deliveryState ? task.deliveryKind+' · '+(states[task.deliveryState]??task.deliveryState) : '—',task.deliveryError);
  cell(row,task.workspace,task.workspaceId);
  const agent=cell(row,null);
  if(task.agentId)agentLink(agent,c.serverId,task.agentId);
  cell(row,task.root);cell(row,new Date(task.updatedAt).toLocaleString());tasks.append(row);
}
if(!tasks.children.length){const row=document.createElement('tr');const td=cell(row,c.projects?.length?'在群里 @机器人 并带上项目名或 PR 链接，任务会出现在这里。':'此路由尚未开启飞书新建任务。');td.className='empty';td.colSpan=7;tasks.append(row);}
const activity=$('activity');activity.replaceChildren();for(const item of data.activity){const row=document.createElement('tr');cell(row,new Date(item.createdAt).toLocaleString());cell(row,item.direction==='inbox'?'飞书 → Agent':'Bridge → 飞书');const state=cell(row,states[item.state]??item.state,item.state);if(['failed','unknown'].includes(item.state))state.className='bad';cell(row,item.id,item.messageId&&item.messageId!==item.id?item.messageId:undefined);cell(row,item.agentId,item.conversation??undefined);cell(row,item.workspaceName,item.workspaceId??undefined);cell(row,item.direction==='outbox'?item.attempts:'—');cell(row,item.error);activity.append(row);}if(!data.activity.length)empty(activity,8);
const bindings=$('bindings');bindings.replaceChildren();for(const item of data.bindings){const row=document.createElement('tr');cell(row,item.conversation);cell(row,item.agentId);bindings.append(row);}if(!data.bindings.length)empty(bindings,2);notice('只读视图；仅显示当前凭据授权的路由。');}
async function refresh(){if(!token||request)return;const ownEpoch=epoch,controller=new AbortController();request=controller;const timeout=setTimeout(()=>controller.abort(),8000);try{const response=await fetch('/ui/api/snapshot',{headers:{Authorization:'Bearer '+token},signal:controller.signal,cache:'no-store',redirect:'error'});if(ownEpoch!==epoch)return;if(response.status===401){clear();notice('路由凭据无效或已撤销，请重新选择。',true);return;}if(!response.ok)throw new Error('unavailable');const data=await response.json();if(ownEpoch===epoch)render(data);}catch{if(ownEpoch===epoch){text('overall','状态未知');$('overall').className='badge bad';notice('无法获取最新状态；若下方保留数据，它仅代表上次刷新结果。',true);}}finally{clearTimeout(timeout);if(request===controller)request=undefined;}}
function connect(value){clear();if(value.length<32||value.length>4096){notice('请选择有效的路由凭据文件或输入 Token。',true);return;}token=value;notice('正在读取路由状态…');void refresh();}
$('login-form').addEventListener('submit',event=>{event.preventDefault();connect($('token').value.trim());});
$('token-file').addEventListener('change',async event=>{const file=event.target.files?.[0],currentEpoch=epoch;if(!file)return;if(file.size>4096){notice('凭据文件过大。',true);event.target.value='';return;}try{const value=(await file.text()).trim();if(currentEpoch===epoch)connect(value);}catch{notice('无法读取凭据文件。',true);}});
$('inspect').addEventListener('click',async()=>{
  const own=epoch;
  $('inspect').disabled=true;fields('checks',[['状态','正在查询飞书…']]);
  try{
    const response=await fetch('/ui/api/feishu',{headers:{Authorization:'Bearer '+token},cache:'no-store',redirect:'error',signal:AbortSignal.timeout(35000)});
    if(!response.ok)throw Error();
    const data=await response.json();
    if(own!==epoch)return;
    const rows=data.checks.map(c=>[c.feature,({granted:'已授权',missing:'未查到授权',unknown:'无法确认'})[c.status]+' · '+c.scope]);
    if(data.discovery!=='not_applicable')rows.push(['群机器人',data.discovery==='complete'?'查询完成，发现 '+data.bots.length+' 个':'未能完整查询']);
    for(const b of data.bots)rows.push([b.name,(b.authorized?'已授权':'未授权')+' · '+b.openId]);
    fields('checks',rows);
  }catch{if(own===epoch)fields('checks',[['状态','查询失败，请核对飞书连接及查看凭据']]);}
  finally{$('inspect').disabled=false;}
});
$('refresh').addEventListener('click',()=>void refresh());$('logout').addEventListener('click',()=>{clear();notice('已退出，页面中的凭据已清除。');});
setInterval(()=>{if(!document.hidden)void refresh();},5000);
`;

export function dashboardAsset(path: string): Asset | undefined {
  if (path === "/" || path === "/ui/") return { type: "text/html; charset=utf-8", body: html };
  if (path === "/ui/style.css") return { type: "text/css; charset=utf-8", body: css };
  if (path === "/ui/app.js") return { type: "application/javascript; charset=utf-8", body: js };
  return undefined;
}
